import { useState, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { isTransientConnectionError } from '../utils/api'
import toast from 'react-hot-toast'
import SEOHead from '../components/SEOHead'
import PasswordStrengthIndicator, { checkPasswordStrength } from '../components/PasswordStrengthIndicator'

function makeSubmissionKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `reg_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`
}

export default function Register() {
  const [form, setForm] = useState({ name:'', email:'', password:'', role:'student', institution:'' })
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [conflictEmail, setConflictEmail] = useState('')
  const [inlineError, setInlineError] = useState('')
  const submittingRef = useRef(false)
  const attemptRef = useRef({ signature: '', key: '', hadNetworkDrop: false })
  const { register, login } = useAuth()
  const navigate = useNavigate()
  const set = (k, v) => {
    if (k === 'email' || k === 'password') {
      setConflictEmail('')
      setInlineError('')
    }
    setForm(f => ({ ...f, [k]: v }))
  }

  const handleSubmit = async e => {
    e.preventDefault()
    if (submittingRef.current || loading) return
    setConflictEmail('')
    setInlineError('')

    if (!form.name.trim()) { toast.error('Please enter your full name'); return }
    if (form.name.trim().length < 2) { toast.error('Full name must be at least 2 characters'); return }
    if (!form.email.trim()) { toast.error('Please enter your email address'); return }
    
    const pwCheck = checkPasswordStrength(form.password)
    if (!pwCheck.isValid) {
      if (!pwCheck.rules.length.valid) toast.error('Password must be at least 7 characters long')
      else if (!pwCheck.rules.letters.valid) toast.error('Password must contain at least 4 letters')
      else if (!pwCheck.rules.numbers.valid) toast.error('Password must contain at least 2 numbers')
      else if (!pwCheck.rules.special.valid) toast.error('Password must contain at least 1 special character (!@#$%)')
      return
    }

    const signature = `${form.email.toLowerCase().trim()}::${form.password}`
    if (attemptRef.current.signature !== signature) {
      attemptRef.current = {
        signature,
        key: makeSubmissionKey(),
        hadNetworkDrop: false
      }
    }

    submittingRef.current = true
    setLoading(true)
    try {
      await register(form, attemptRef.current.key)
      attemptRef.current = { signature: '', key: '', hadNetworkDrop: false }
      toast.success(`Welcome to Notivexa, ${form.name}! 📖`)
      navigate('/dashboard')
    } catch (err) {
      const status = err?.response?.status
      const droppedOnWire = isTransientConnectionError(err)
      const retriedAfterDrop = Boolean(err?.wasRetriedAfterNetworkError || attemptRef.current.hadNetworkDrop)

      if (droppedOnWire) {
        attemptRef.current.hadNetworkDrop = true
        const msg = 'Connection was interrupted while reaching the server. Please wait a moment and click "Create Free Account" again.'
        setInlineError(msg)
        toast.error(msg)
        return
      }

      if (status === 409) {
        // If our previous attempt dropped mid-flight after the backend created the account,
        // securely sign in using the exact password the user just entered.
        if (retriedAfterDrop) {
          try {
            const loginResult = await login(form.email, form.password)
            if (loginResult && loginResult.mfaRequired) {
              navigate('/login', { state: { email: form.email.trim() } })
              return
            }
            attemptRef.current = { signature: '', key: '', hadNetworkDrop: false }
            toast.success(`Welcome to Notivexa, ${form.name}! 📖`)
            navigate('/dashboard')
            return
          } catch (loginErr) {
            if (loginErr?.response?.status >= 500) {
              const serverMsg = loginErr?.response?.data?.error || 'Server error while verifying account.'
              setInlineError(serverMsg)
              if (!loginErr._toastShown) toast.error(serverMsg)
              return
            }
            // Fall through to standard duplicate-account prompt if credentials don't match
          }
        }
        attemptRef.current.hadNetworkDrop = false
        setConflictEmail(form.email.trim())
        toast.error('Email is already registered. Please sign in.')
      } else {
        const msg = err?.response?.data?.error || 'Registration could not be completed. Please try again.'
        setInlineError(msg)
        if (!err?._toastShown) {
          toast.error(msg)
        }
      }
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }

  return (
    <div className="auth-bg">
      <SEOHead
        title="Create Free Student or Teacher Account"
        description="Sign up for Notivexa. Convert textbooks and lectures into handwritten notes in 15 fonts, Bloom's Taxonomy exams, flashcards, and audio lectures."
        canonical="/register"
      />
      <div style={{ position:'absolute', width:500, height:500, borderRadius:'50%', background:'#78A2D2', opacity:.07, top:-200, left:-150 }} />
      <div style={{ position:'absolute', width:400, height:400, borderRadius:'50%', background:'#FEFFAF', opacity:.06, bottom:-150, right:-100 }} />
      <div className="auth-c">
        <div style={{ textAlign:'center', marginBottom:20 }}>
          <div style={{ width:50, height:50, background:'linear-gradient(135deg,#78A2D2,#FEFFAF)', borderRadius:14, display:'flex', alignItems:'center', justifyContent:'center', fontSize:24, margin:'0 auto 12px' }}>📖</div>
          <h1 style={{ fontFamily:'Sora,sans-serif', fontSize:21, fontWeight:800, margin: 0, padding: 0 }}>Create Account</h1>
          <div style={{ fontSize:12, color:'var(--ink3)', marginTop:3 }}>Sign up to save notes, flashcards, and presentations permanently</div>
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:9, marginBottom:16 }}>
          {['student','teacher'].map(r => (
            <div
              key={r}
              onClick={() => set('role',r)}
              style={{
                border:`1.5px solid ${form.role===r?'var(--brand)':'var(--bdr2)'}`,
                borderRadius:9,
                padding:9,
                textAlign:'center',
                cursor:'pointer',
                background:form.role===r?'rgba(79,70,229,.06)':'#fff',
                transition:'.15s'
              }}
            >
              <div style={{ fontSize:18, marginBottom:2 }}>{r==='student'?'🎒':'👩‍🏫'}</div>
              <div style={{ fontSize:12, fontWeight:700, color:form.role===r?'var(--brand)':'var(--ink2)', textTransform:'capitalize' }}>
                {r === 'student' ? 'Student' : 'Teacher / Prof'}
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={handleSubmit}>
          <div className="fg">
            <label className="fl">Full Name *</label>
            <input
              className="fi"
              placeholder="e.g. Aryan Sharma"
              value={form.name}
              onChange={e => set('name',e.target.value)}
              autoComplete="name"
              required
            />
          </div>

          <div className="fg">
            <label className="fl">Email Address *</label>
            <input
              className="fi"
              type="email"
              placeholder="e.g. name@college.edu or personal email"
              value={form.email}
              onChange={e => set('email',e.target.value)}
              autoComplete="email"
              required
            />
          </div>

          <div className="fg">
            <label className="fl">Institution / University (Optional)</label>
            <input
              className="fi"
              placeholder="IIT Bombay, Mumbai University, etc."
              value={form.institution}
              onChange={e => set('institution',e.target.value)}
            />
          </div>

          <div className="fg">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="fl">Password *</label>
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                style={{ background: 'none', border: 'none', color: 'var(--brand)', fontSize: 11.5, cursor: 'pointer', fontWeight: 600 }}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            <input
              className="fi"
              type={showPassword ? 'text' : 'password'}
              placeholder="Create a strong password"
              value={form.password}
              onChange={e => set('password',e.target.value)}
              autoComplete="new-password"
              required
            />
            <PasswordStrengthIndicator password={form.password} />
          </div>

          {conflictEmail && (
            <div
              role="alert"
              style={{
                background: 'rgba(245, 158, 11, 0.1)',
                border: '1px solid rgba(245, 158, 11, 0.4)',
                borderRadius: 10,
                padding: '10px 12px',
                marginBottom: 10,
                fontSize: 12.5,
                color: '#92400E'
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 4 }}>
                An account with <strong>{conflictEmail}</strong> is already registered.
              </div>
              <button
                type="button"
                className="btn btn-s btn-sm"
                onClick={() => navigate('/login', { state: { email: conflictEmail } })}
                style={{ fontWeight: 700, marginTop: 4 }}
              >
                Sign In with this email →
              </button>
            </div>
          )}

          {inlineError && !conflictEmail && (
            <div
              role="alert"
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                borderRadius: 10,
                padding: '10px 12px',
                marginBottom: 10,
                fontSize: 12.5,
                color: '#991B1B'
              }}
            >
              {inlineError}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-p btn-lg wf"
            disabled={loading}
            style={{ marginTop: 10 }}
          >
            {loading ? '⏳ Creating Account...' : '📖 Create Free Account'}
          </button>
        </form>

        <div style={{ textAlign:'center', marginTop:16, fontSize:12.5, color:'var(--ink2)' }}>
          Already have an account?{' '}
          <Link to="/login" style={{ color:'var(--brand)', fontWeight:700 }}>
            Sign in
          </Link>
        </div>
      </div>
    </div>
  )
}
