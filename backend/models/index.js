const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  name:        { type: String, required: true, trim: true },
  email:       { type: String, required: true, unique: true, lowercase: true, trim: true },
  password:    { type: String, required: true, minlength: 6, select: false },
  role:        { type: String, enum: ['student','teacher','admin'], default: 'student' },
  institution: { type: String, default: '' },
  preferredLanguage: { type: String, default: 'English' },
  defaultOutputLanguage: { type: String, default: 'english' },
  isActive:    { type: Boolean, default: true },
  mfaEnabled:  { type: Boolean, default: false },
  mfaOtp:      { type: String, select: false },
  mfaOtpExpires: { type: Date, select: false },
  mfaOtpAttempts: { type: Number, default: 0, select: false },
  mfaOtpSentAt: { type: Date, select: false },
  resetPasswordOtp: { type: String, select: false },
  resetPasswordExpires: { type: Date, select: false },
  resetPasswordAttempts: { type: Number, default: 0, select: false },
  resetPasswordOtpSentAt: { type: Date, select: false },
  studyStats:  {
    documentsUploaded: { type: Number, default: 0 },
    notesGenerated:    { type: Number, default: 0 },
    flashcardsCreated: { type: Number, default: 0 }
  }
}, { timestamps: true });

userSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  if (typeof this.password !== 'string' || !this.password) {
    return next(new Error('Password must be a non-empty string.'));
  }
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

userSchema.methods.comparePassword = async function(p) {
  if (typeof p !== 'string' || typeof this.password !== 'string' || !this.password) {
    return false;
  }
  return bcrypt.compare(p, this.password);
};

userSchema.methods.toJSON = function() {
  const o = this.toObject();
  delete o.password;
  delete o.mfaOtp;
  delete o.mfaOtpExpires;
  delete o.resetPasswordOtp;
  delete o.resetPasswordExpires;
  delete o.resetPasswordAttempts;
  return o;
};

const sectionSchema = new mongoose.Schema({
  title:     { type: String, trim: true },
  content:   { type: String, default: '' },
  wordCount: { type: Number, default: 0 }
});

const documentSchema = new mongoose.Schema({
  user:          { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title:         { type: String, required: true, trim: true },
  originalName:  { type: String },
  fileType:      { type: String, enum: ['pdf','image','youtube','url','video','docx'], default: 'pdf' },
  size:          { type: Number, default: 0 },
  filePath:      { type: String, required: true },
  status:        { type: String, enum: ['queued','processing','ready','partial','error'], default: 'processing', index: true },
  errorMessage:  { type: String, default: '' },
  extractedText: { type: String, default: '' },
  documentType: {
    type: String,
    enum: [
      'academic_textbook',
      'novel_fiction',
      'poetry_literature',
      'history_biography',
      'science_mathematics',
      'computer_science',
      'research_paper',
      'study_guide',
      'reference_manual',
      'general_nonfiction'
    ],
    default: 'academic_textbook'
  },
  documentTypeUserOverridden: { type: Boolean, default: false },
  author:        { type: String, default: '' },
  chapters: [{
    index:      { type: Number },
    title:      { type: String },
    content:    { type: String },
    wordCount:  { type: Number, default: 0 },
    isInferred: { type: Boolean, default: false }
  }],
  extractionQuality: {
    score:        { type: Number, default: 100 },
    confidence:   { type: Number, default: 100 },
    warning:      { type: String, default: '' },
    isLowQuality: { type: Boolean, default: false }
  },
  sections:      [sectionSchema],
  pageCount:     { type: Number, default: 0 },
  wordCount:     { type: Number, default: 0 },
  subject:       { type: String, default: 'General' },
  contentHash:      { type: String, index: true },
  extractionMethod: { type: String, enum: ['native','ocr','hybrid','gemini_vision'], default: 'native' },
  ocrConfidence:    { type: Number, default: 100 },
  primaryLanguage:   { type: String, default: 'en' },
  detectedLanguages: [{ type: String }],
  isRTL:            { type: Boolean, default: false },
  pageResults: [{
    pageNumber: { type: Number },
    text:       { type: String },
    method:     { type: String, enum: ['native','ocr','gemini_vision'] },
    status:     { type: String, enum: ['queued','processing','ready','partial','success','warning','failed'] },
    confidence: { type: Number, default: 100 },
    wordCount:  { type: Number, default: 0 }
  }],
  outputs: [{
    type:      { type: String },
    language:  { type: String, default: 'English' },
    fileName:  { type: String },
    filePath:  { type: String },
    fileSize:  { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
  }],
  imagePaths: [{ type: String }],
  diagrams: [{
    page:     { type: Number, default: 1 },
    fileName: { type: String },
    base64:   { type: String }
  }]
}, { timestamps: true });

documentSchema.index({ user: 1, createdAt: -1 });
documentSchema.index({ user: 1, status: 1 });

const flashcardSchema = new mongoose.Schema({
  user:          { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  documentId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Document' },
  documentTitle: { type: String, default: '' },
  title:         { type: String, required: true },
  subject:       { type: String, default: 'General' },
  language:      { type: String, default: 'English' },
  cards: [{
    question:   { type: String, required: true },
    answer:     { type: String, required: true },
    difficulty: { type: String, enum: ['easy','medium','hard'], default: 'medium' },
    isKnown:    { type: Boolean, default: false }
  }],
  totalCards:    { type: Number, default: 0 },
  masteredCards: { type: Number, default: 0 }
}, { timestamps: true });

flashcardSchema.index({ user: 1, createdAt: -1 });

const chatSchema = new mongoose.Schema({
  user:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  docId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Document' },
  docTitle: { type: String, default: '' },
  messages: [{
    role:      { type: String, enum: ['user','assistant'], required: true },
    content:   { type: String, required: true },
    timestamp: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

chatSchema.index({ user: 1, updatedAt: -1 });

const planSchema = new mongoose.Schema({
  user:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title:      { type: String, required: true },
  examDate:   { type: Date },
  subjects:   [String],
  dailyHours: { type: Number, default: 6 },
  isActive:   { type: Boolean, default: true, index: true },
  tasks: [{
    day:       { type: String },
    subject:   { type: String },
    task:      { type: String },
    duration:  { type: Number, default: 60 },
    completed: { type: Boolean, default: false },
    priority:  { type: String, enum: ['low','medium','high'], default: 'medium' }
  }]
}, { timestamps: true });

planSchema.index({ user: 1, isActive: 1 });

const videoJobSchema = new mongoose.Schema({
  user:           { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  docId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Document' },
  docTitle:       { type: String, default: '' },
  sourceType:     { type: String, enum: ['book', 'chapter', 'notes', 'summary', 'custom'], default: 'book' },
  chapter:        { type: String, default: '' },
  sectionIndex:   { type: Number, default: null },
  title:          { type: String, required: true },
  subject:        { type: String, default: 'General' },
  language:       { type: String, default: 'English' },
  contentHash:    { type: String, index: true, default: '' },
  mode:           { type: String, enum: ['explainer', 'presenter', 'handwritten'], default: 'handwritten' },
  paperStyle:     { type: String, default: 'graph_paper' },
  inkColor:       { type: String, default: '#1D4ED8' },
  voice:          { type: String, default: 'auto' },
  narrationSpeed: { type: Number, default: 1.0 },
  presenterId:    { type: String, default: 'teacher_1' },
  sceneData:      { type: mongoose.Schema.Types.Mixed, default: null },
  qualityChecks:  {
    mp4Exists:        { type: Boolean, default: false },
    audioPresent:     { type: Boolean, default: false },
    durationVerified: { type: Boolean, default: false },
    lipSyncVerified:  { type: Boolean, default: false },
    verifiedAt:       { type: Date }
  },
  style:          { type: String, default: 'animated_handwritten' },
  audienceLevel:  { type: String, default: 'intermediate' },
  aspectRatio:    { type: String, enum: ['16:9', '9:16', '1:1'], default: '9:16' },
  durationSeconds:{ type: Number, default: 18 },
  storyboard: [{
    sceneNumber:       { type: Number },
    learningObjective: { type: String },
    sourceTopic:       { type: String },
    visualDescription: { type: String },
    mainSubject:       { type: String },
    cameraDirection:   { type: String },
    onScreenText:      { type: String },
    heading:           { type: String },
    handwrittenLines:  [{ type: String }],
    formula:           { type: String },
    durationSeconds:   { type: Number, default: 6 },
    narration:         { type: String },
    continuityNote:    { type: String }
  }],
  status:         { type: String, enum: ['pending', 'storyboard_ready', 'generating_scenes', 'processing_media', 'completed', 'failed'], default: 'pending', index: true },
  progress:       { type: String, default: 'Queued for generation' },
  engine:         { type: String, default: 'google_veo' },
  modelUsed:      { type: String, default: 'veo-3.1-generate-preview' },
  veoOperationIds:[String],
  clips: [{
    sceneNumber: Number,
    fileName: String,
    filePath: String,
    duration: Number,
    isVeo: Boolean,
    isHandwritten: Boolean
  }],
  finalVideoUrl:  { type: String, default: '' },
  finalVideoPath: { type: String, default: '' },
  audioUrl:       { type: String, default: '' },
  subtitlesUrl:   { type: String, default: '' },
  fileSize:       { type: Number, default: 0 },
  error:          { type: String, default: null },
  completedAt:    { type: Date }
}, { timestamps: true });

videoJobSchema.index({ user: 1, createdAt: -1 });

module.exports = {
  User:      mongoose.model('User',      userSchema),
  Document:  mongoose.model('Document',  documentSchema),
  Flashcard: mongoose.model('Flashcard', flashcardSchema),
  Chat:      mongoose.model('Chat',      chatSchema),
  Plan:      mongoose.model('Plan',      planSchema),
  VideoJob:  mongoose.model('VideoJob',  videoJobSchema)
};
