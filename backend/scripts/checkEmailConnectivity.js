const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');

function loadEnvIfMain() {
  const dotenv = require('dotenv');
  const candidateEnvPaths = [
    path.join(__dirname, '..', '.env'),
    path.join(process.cwd(), '.env'),
    '/etc/secrets/.env'
  ];
  for (const envPath of candidateEnvPaths) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
    }
  }
}

function maskEmailAddress(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return '(unset)';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local[0]}${'*'.repeat(Math.min(6, local.length - 2))}${local[local.length - 1]}@${domain}`;
}

function readSmtpLine(socket, expectedPrefixes, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      const err = new Error(`Timed out waiting for SMTP response (${expectedPrefixes.join('/')})`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      // Check for final non-continuation SMTP line (e.g. "250 OK", not "250-...")
      for (const line of lines) {
        if (/^\d{3}\s/.test(line)) {
          cleanup();
          const code = line.slice(0, 3);
          if (expectedPrefixes.some(p => code.startsWith(p))) {
            resolve({ code, fullResponse: buffer.trim() });
          } else {
            const err = new Error(`Unexpected SMTP reply ${code}: ${line}`);
            err.code = 'ESMTP_REPLY';
            reject(err);
          }
          return;
        }
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      const err = new Error('SMTP socket closed unexpectedly during diagnostic check');
      err.code = 'ECONNRESET';
      reject(err);
    };

    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function checkDns(host) {
  const startedAt = Date.now();
  try {
    const records = await dns.lookup(host, { all: true });
    return {
      ok: Array.isArray(records) && records.length > 0,
      host,
      addresses: records.map(r => ({ address: r.address, family: r.family })),
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    return {
      ok: false,
      host,
      code: err?.code || 'EDNS',
      error: err?.message || 'DNS lookup failed',
      latencyMs: Date.now() - startedAt
    };
  }
}

async function checkTcpAndStartTls(host, port, { timeoutMs = 8000, expectImplicitTls = false } = {}) {
  const startedAt = Date.now();
  let socket;

  try {
    socket = await new Promise((resolve, reject) => {
      const conn = expectImplicitTls
        ? tls.connect({ host, port, servername: host, minVersion: 'TLSv1.2', family: 4 })
        : net.createConnection({ host, port, family: 4 });

      const timer = setTimeout(() => {
        conn.destroy();
        const err = new Error(`TCP connection timeout after ${timeoutMs}ms (${host}:${port})`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs);

      conn.once(expectImplicitTls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        resolve(conn);
      });

      conn.once('error', (err) => {
        clearTimeout(timer);
        conn.destroy();
        reject(err);
      });
    });

    const tcpLatencyMs = Date.now() - startedAt;

    if (expectImplicitTls) {
      const banner = await readSmtpLine(socket, ['220'], timeoutMs);
      socket.write('QUIT\r\n');
      socket.end();
      return {
        ok: true,
        tcpReachable: true,
        startTlsSupported: false,
        tlsNegotiated: true,
        tlsProtocol: socket.getProtocol ? socket.getProtocol() : 'TLS',
        latencyMs: tcpLatencyMs,
        bannerCode: banner.code
      };
    }

    const banner = await readSmtpLine(socket, ['220'], timeoutMs);
    socket.write('EHLO notivexa.local\r\n');
    const ehlo = await readSmtpLine(socket, ['250'], timeoutMs);
    const startTlsAdvertised = /STARTTLS/i.test(ehlo.fullResponse);

    if (!startTlsAdvertised) {
      socket.write('QUIT\r\n');
      socket.end();
      return {
        ok: false,
        tcpReachable: true,
        startTlsSupported: false,
        tlsNegotiated: false,
        latencyMs: tcpLatencyMs,
        bannerCode: banner.code,
        error: 'SMTP server did not advertise STARTTLS capability.'
      };
    }

    socket.write('STARTTLS\r\n');
    await readSmtpLine(socket, ['220'], timeoutMs);

    const tlsSocket = await new Promise((resolve, reject) => {
      const secureSock = tls.connect({
        socket,
        servername: host,
        minVersion: 'TLSv1.2'
      });
      const timer = setTimeout(() => {
        secureSock.destroy();
        const err = new Error('STARTTLS handshake timed out');
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs);

      secureSock.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(secureSock);
      });

      secureSock.once('error', (err) => {
        clearTimeout(timer);
        secureSock.destroy();
        reject(err);
      });
    });

    const tlsProtocol = tlsSocket.getProtocol ? tlsSocket.getProtocol() : 'TLSv1.2+';
    const authorized = Boolean(tlsSocket.authorized);
    tlsSocket.write('EHLO notivexa.local\r\n');
    await readSmtpLine(tlsSocket, ['250'], timeoutMs).catch(() => {});
    tlsSocket.write('QUIT\r\n');
    tlsSocket.end();

    return {
      ok: true,
      tcpReachable: true,
      startTlsSupported: true,
      tlsNegotiated: true,
      tlsProtocol,
      certificateAuthorized: authorized,
      latencyMs: Date.now() - startedAt,
      bannerCode: banner.code
    };
  } catch (err) {
    if (socket && !socket.destroyed) socket.destroy();
    const code = String(err?.code || 'ECONNECTION').toUpperCase();
    return {
      ok: false,
      tcpReachable: false,
      startTlsSupported: false,
      tlsNegotiated: false,
      code,
      error: err?.message || 'TCP/STARTTLS connectivity check failed',
      latencyMs: Date.now() - startedAt
    };
  }
}

async function runConnectivityDiagnostics({ verifyAuth = true, timeoutMs = 8000 } = {}) {
  const emailService = require('../services/emailService');
  const cfg = emailService.getEmailConfig();
  const status = emailService.getEmailStatus(cfg);

  const safeConfig = {
    provider: status.provider,
    transportMode: status.transportMode,
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    requireTLS: cfg.requireTLS,
    userMasked: maskEmailAddress(cfg.smtpUser),
    fromMasked: maskEmailAddress(cfg.from?.email),
    fromMatchedToUser: Boolean(cfg.senderMatched),
    passwordConfigured: Boolean(cfg.smtpPass && cfg.smtpPass.length > 0),
    configured: cfg.smtpConfigured,
    configIssue: cfg.configIssue || null
  };

  const dnsResult = await checkDns(cfg.smtpHost);
  const tcpStartTlsResult = dnsResult.ok
    ? await checkTcpAndStartTls(cfg.smtpHost, cfg.smtpPort, {
      timeoutMs,
      expectImplicitTls: Boolean(cfg.smtpSecure)
    })
    : {
      ok: false,
      tcpReachable: false,
      startTlsSupported: false,
      tlsNegotiated: false,
      skipped: true,
      error: 'Skipped TCP/STARTTLS check because DNS resolution failed.'
    };

  let authResult = null;
  if (verifyAuth) {
    if (!tcpStartTlsResult.ok) {
      authResult = {
        ok: false,
        skipped: true,
        error: 'Skipped SMTP authentication verify because network/STARTTLS reachability failed.'
      };
    } else if (!cfg.smtpConfigured) {
      authResult = {
        ok: false,
        skipped: true,
        error: cfg.configIssue || 'Gmail SMTP credentials are not configured.'
      };
    } else {
      authResult = await emailService.verifyEmailTransport({ force: true });
      emailService.resetTransporter();
    }
  }

  let diagnosis = 'Gmail SMTP DNS, TCP port 587 STARTTLS, and authentication checks succeeded.';
  if (!dnsResult.ok) {
    diagnosis = `DNS lookup failed for ${cfg.smtpHost} (${dnsResult.code}).`;
  } else if (!tcpStartTlsResult.ok) {
    diagnosis = `Outbound TCP/STARTTLS to ${cfg.smtpHost}:${cfg.smtpPort} failed (${tcpStartTlsResult.code || 'ERROR'}). Note: Render Free Tier blocks outbound SMTP ports 25, 465, and 587 at the network firewall.`;
  } else if (verifyAuth && authResult && !authResult.ok) {
    diagnosis = authResult.error || 'Gmail SMTP authentication failed.';
  }

  return {
    ok: Boolean(dnsResult.ok && tcpStartTlsResult.ok && (!verifyAuth || (authResult && authResult.ok))),
    config: safeConfig,
    dns: dnsResult,
    network: tcpStartTlsResult,
    auth: authResult,
    diagnosis
  };
}

if (require.main === module) {
  loadEnvIfMain();
  const skipAuth = process.argv.includes('--network-only');
  runConnectivityDiagnostics({ verifyAuth: !skipAuth })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error('[Check Email Error]', err?.message || String(err));
      process.exit(1);
    });
}

module.exports = {
  checkDns,
  checkTcpAndStartTls,
  runConnectivityDiagnostics
};
