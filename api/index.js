/**
 * MAIN BACKEND API (api/index.js)
 * Purpose: This file acts as the server-side engine. It handles all sensitive operations 
 * that cannot be done safely in the browser, such as talking to the AI, searching the web, 
 * and sending emails.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const formidableLib = require('formidable');
const { createClient } = require('@supabase/supabase-js');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const nodemailer = require('nodemailer');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

// Mock canvas-related globals to suppress pdfjs warnings in Node.js environment
if (!global.OffscreenCanvas) global.OffscreenCanvas = class { };
if (!global.DOMMatrix) global.DOMMatrix = class { };
if (!global.Path2D) global.Path2D = class { };


// --- EMAIL SETUP ---
// We use Nodemailer to send real emails to students when an admin resolves their query.
const smtpTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587', 10),
  secure: parseInt(process.env.SMTP_PORT || '587', 10) === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

const FROM_EMAIL = process.env.FROM_EMAIL || process.env.SMTP_USER || 'noreply@studysphere.com';

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
};

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

// Sanitize text for WinAnsi encoding (StandardFonts.Helvetica only supports WinAnsi).
// Replace or strip characters outside the supported range to prevent pdf-lib errors.
function sanitizeForWinAnsi(text) {
  if (!text) return '';
  return text
    .replace(/[\u2018\u2019\u201A]/g, "'")   // curly single quotes
    .replace(/[\u201C\u201D\u201E]/g, '"')   // curly double quotes
    .replace(/\u2026/g, '...')               // ellipsis
    .replace(/[\u2013\u2014]/g, '-')         // en/em dash
    .replace(/\u2022/g, '* ')               // bullet
    .replace(/[\u2019]/g, "'")              // right single quote
    .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g, (match) => match) // PRESERVE URDU/ARABIC
    .replace(/[^\x00-\xFF\u0600-\u06FF]/g, '')           // strip anything else non-latin and non-urdu
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''); // strip control chars
}

let cachedPdfParse = null;
let pdfParseLoadAttempted = false;

function getPdfParse() {
  if (pdfParseLoadAttempted) return cachedPdfParse;
  pdfParseLoadAttempted = true;
  try {
    cachedPdfParse = require('pdf-parse');
  } catch (_) {
    cachedPdfParse = null;
  }
  return cachedPdfParse;
}

function sendJson(res, status, payload) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function getSupabaseClients() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY');
  }

  const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const supabasePublic = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return { supabaseAdmin, supabasePublic };
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice(7);
}

async function getAuthContext(req, res, supabaseAdmin, supabasePublic, adminOnly = false) {
  const token = getBearerToken(req);
  if (!token) {
    sendJson(res, 401, { error: 'Missing token' });
    return null;
  }

  const { data: userData, error: userErr } = await supabasePublic.auth.getUser(token);
  if (userErr || !userData?.user) {
    sendJson(res, 401, { error: userErr?.message || 'Invalid token' });
    return null;
  }

  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('*')
    .eq('id', userData.user.id)
    .single();

  if (adminOnly && profile?.role !== 'Admin') {
    sendJson(res, 403, { error: 'Admin access required.' });
    return null;
  }

  return { user: userData.user, profile };
}

async function parseBody(req) {
  if (typeof req.body === 'object' && req.body !== null) return req.body;
  if (typeof req.body === 'string') return req.body ? JSON.parse(req.body) : {};

  // Fallback for runtimes where body parsing is disabled/unavailable.
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch (_) {
    return {};
  }
}

function parseForm(req) {
  const formFactory =
    formidableLib.formidable ||
    formidableLib.default ||
    null;

  const formOptions = {
    multiples: false,
    keepExtensions: true,
    uploadDir: os.tmpdir(),
    maxFileSize: 20 * 1024 * 1024,
  };

  const form = formFactory
    ? formFactory(formOptions)
    : new formidableLib.IncomingForm(formOptions);

  return new Promise((resolve, reject) => {
    form.parse(req, (err, fields, files) => {
      if (err) reject(err);
      else resolve({ fields, files });
    });
  });
}

function getField(fields, key) {
  const v = fields[key];
  return Array.isArray(v) ? v[0] : v;
}

function getFile(files, key) {
  const v = files[key];
  return Array.isArray(v) ? v[0] : v;
}

function decodePdfLiteralString(literal) {
  if (!literal) return '';
  let out = '';
  for (let i = 0; i < literal.length; i += 1) {
    const ch = literal[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = literal[i + 1];
    if (!next) break;
    if (next === 'n') { out += '\n'; i += 1; continue; }
    if (next === 'r') { out += '\r'; i += 1; continue; }
    if (next === 't') { out += '\t'; i += 1; continue; }
    if (next === 'b') { out += '\b'; i += 1; continue; }
    if (next === 'f') { out += '\f'; i += 1; continue; }
    if (next === '(' || next === ')' || next === '\\') { out += next; i += 1; continue; }
    if (/[0-7]/.test(next)) {
      let oct = next;
      if (/[0-7]/.test(literal[i + 2] || '')) oct += literal[i + 2];
      if (/[0-7]/.test(literal[i + 3] || '')) oct += literal[i + 3];
      out += String.fromCharCode(parseInt(oct, 8));
      i += oct.length;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

function normalizeUrduForAI(text) {
  if (!text) return '';
  return text
    .replace(/\u200f|\u200e/g, '') // remove RTL/LTR marks
    .replace(/\s+/g, ' ')
    .trim();
}

function containsUrdu(text) {
  return /[\u0600-\u06FF]/.test(text || '');
}

/**
 * Normalizes Urdu text by fixing common encoding/font issues found in PDFs.
 */
function normalizeUrduText(text) {
  if (!text) return '';
  return text
    .replace(/\s+/g, ' ')      // Fix multiple spaces
    .replace(/ﺍ/g, 'ا')        // Fix custom Alif
    .replace(/ﻻ/g, 'لا')       // Fix custom Laam-Alif
    .replace(/[\uFDFA-\uFDFB]/g, (m) => m) // Preserve common Islamic symbols (ﷺ, ﷻ)
    .replace(/[\uFE70-\uFEFF]/g, (m) => m) // Keep Arabic Presentation Forms
    .replace(/\uFFFD/g, '')               // Remove garbage markers
    .trim();
}

/**
 * Detects if the extracted text looks like garbage/broken encoding.
 */
function looksBroken(text) {
  if (!text || text.length < 50) return true;
  // Look for the "Replacement Character" () which indicates encoding failure
  const garbageCount = (text.match(/\uFFFD/g) || []).length;
  return garbageCount > (text.length * 0.05); // More than 5% garbage
}

/**
 * Professional PDF Extraction using PDF.js (Mozilla)
 * Handles Urdu ligatures and font mapping much better than pdf-parse.
 */
async function extractWithPdfJS(buffer) {
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      disableFontFace: false
    });
    const pdf = await loadingTask.promise;
    let fullText = '';

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();

      // Sort items by vertical position (top to bottom) then horizontal (left to right)
      // This is the most reliable way to handle both languages and multi-column layouts
      const items = content.items.sort((a, b) => {
        if (Math.abs(a.transform[5] - b.transform[5]) > 5) {
          return b.transform[5] - a.transform[5]; // Top to bottom
        }
        return a.transform[4] - b.transform[4]; // Left to right
      });

      let pageText = '';
      let lastY = -1;
      let lastX = -1;

      for (const item of items) {
        if (!item.str || item.str.trim() === '') continue;

        // New line detection
        if (lastY !== -1 && Math.abs(item.transform[5] - lastY) > 5) {
          pageText += '\n';
          lastX = -1;
        }

        // Space detection
        if (lastX !== -1 && (item.transform[4] - lastX) > 3) {
          pageText += ' ';
        }

        pageText += item.str;
        lastX = item.transform[4] + (item.width || 0);
        lastY = item.transform[5];
      }
      fullText += pageText + '\n\n';
    }

    return normalizeUrduForAI(fullText);
  } catch (err) {
    console.error('Universal PDF.js extraction failed:', err);
    return '';
  }
}

function extractPdfTextHeuristic(buffer) {
  // Best-effort fallback: parse text operators from raw + flate-decoded streams.
  const raw = buffer.toString('latin1');
  const candidateContents = [raw];

  // Try to inflate compressed streams that commonly hold page text operators.
  const streamToken = 'stream';
  const endStreamToken = 'endstream';
  let cursor = 0;
  while (cursor < raw.length) {
    const sIdx = raw.indexOf(streamToken, cursor);
    if (sIdx === -1) break;
    const eIdx = raw.indexOf(endStreamToken, sIdx + streamToken.length);
    if (eIdx === -1) break;

    let dataStart = sIdx + streamToken.length;
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
    else if (raw[dataStart] === '\n') dataStart += 1;
    else if (raw[dataStart] === '\r') dataStart += 1;

    const dataEnd = eIdx > dataStart ? eIdx : dataStart;
    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    if (compressedSlice.length > 8) {
      try {
        const inflated = zlib.inflateSync(compressedSlice);
        if (inflated?.length) candidateContents.push(inflated.toString('latin1'));
      } catch (_) {
        try {
          const inflatedRaw = zlib.inflateRawSync(compressedSlice);
          if (inflatedRaw?.length) candidateContents.push(inflatedRaw.toString('latin1'));
        } catch (_) {
          // Non-deflate stream or invalid slice; ignore and continue.
        }
      }
    }
    cursor = eIdx + endStreamToken.length;
  }

  const chunks = [];
  const tjRegex = /\((?:\\.|[^\\)])*\)\s*Tj/g;
  const tjArrayRegex = /\[(.*?)\]\s*TJ/gs;

  for (const content of candidateContents) {
    const tjMatches = content.match(tjRegex) || [];
    for (const match of tjMatches) {
      const start = match.indexOf('(');
      const end = match.lastIndexOf(')');
      if (start >= 0 && end > start) {
        chunks.push(decodePdfLiteralString(match.slice(start + 1, end)));
      }
    }

    let m;
    while ((m = tjArrayRegex.exec(content)) !== null) {
      const arr = m[1] || '';
      const litRegex = /\((?:\\.|[^\\)])*\)/g;
      const literals = arr.match(litRegex) || [];
      for (const lit of literals) {
        chunks.push(decodePdfLiteralString(lit.slice(1, -1)));
      }
    }
  }

  return chunks
    .filter(c => c.length > 1) // Ignore single-character noise
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeExtractedText(text, maxChars = 650) {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastSentence = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf('? '), sliced.lastIndexOf('! '));
  if (lastSentence > 180) return sliced.slice(0, lastSentence + 1).trim();
  return `${sliced.trim()}...`;
}

function isGenericDocumentSummaryRequest(message) {
  const q = (message || '').toLowerCase().trim();
  if (!q) return false;
  const patterns = [
    'explain this document',
    'explain from this document',
    'summary of this document',
    'summarize this document',
    'summarise this document',
    '5-point summary',
    '5 point summary',
    'give me summary',
    'what is this document about',
  ];
  return patterns.some((p) => q.includes(p));
}

async function readUploadedFile(file) {
  const sourcePath = file?.filepath || file?.path;
  if (!sourcePath) throw new Error('Uploaded file path is missing.');
  return fs.promises.readFile(sourcePath);
}

/**
 * Function: runQuickCrawler
 * Purpose: Searches the web for an answer if the AI doesn't know it from the notes.
 * Logic: 
 * 1. It first tries DuckDuckGo for a fast snippet.
 * 2. If no snippet is found, it uses AI "Deep Research" to generate an authentic answer.
 */
async function runQuickCrawler(question) {
  const q = (question || '').trim();
  if (!q) return '';

  let result = '';
  try {
    const ddg = new URL('https://api.duckduckgo.com/');
    ddg.searchParams.set('q', q);
    ddg.searchParams.set('format', 'json');
    ddg.searchParams.set('no_html', '1');
    ddg.searchParams.set('no_redirect', '1');

    const resp = await fetch(ddg.toString());
    if (resp.ok) {
      const data = await resp.json();
      const lines = [];
      if (data.AbstractText) lines.push(data.AbstractText);
      if (Array.isArray(data.RelatedTopics)) {
        for (const item of data.RelatedTopics) {
          if (item?.Text) lines.push(item.Text);
          if (lines.length >= 2) break;
        }
      }
      result = lines.join('\n\n');
    }
  } catch (_) {
    // Basic search failed, proceed to AI fallback
  }

  // AI Fallback: Use Groq as a "Deep Educational Searcher"
  if (!result || result.length < 20) {
    const aiPrompt = `You are a professional educational researcher. 
    The student asked: "${q}"
    Provide a concise, authentic answer suitable for a school student. 
    Cite facts from reputable sources like Wikipedia, Britannica, or academic textbooks.
    Format it clearly so the Admin can review and send it to the student.`;

    try {
      const aiResponse = await askGroq(aiPrompt);
      if (aiResponse) {
        result = `[AI Research Fallback]:\n${aiResponse}`;
      }
    } catch (err) {
      console.error('Crawler AI fallback failed:', err);
    }
  }

  return result || 'Crawler could not find a clear match even with AI fallback.';
}

/**
 * Function: extractPdfTextFromStorage
 * Purpose: Downloads a PDF from Supabase Storage and converts it into raw text.
 * Why: This is the core of our RAG system—it allows the AI to "read" your uploaded notes.
 */
async function extractPdfTextFromStorage(supabaseAdmin, bucket, filePath) {
  const { data, error } = await supabaseAdmin.storage.from(bucket).download(filePath);
  if (error || !data) return '';

  try {
    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // DEBUG: Log the first few bytes to see if it's a valid PDF
    // console.log(`Processing PDF: ${filePath} (${buffer.length} bytes)`);

    // PRIMARY METHOD: PDF.js (High quality Urdu support)
    let parsedText = await extractWithPdfJS(buffer);

    // SECONDARY METHOD: pdf-parse (Legacy fallback)
    if (!parsedText || looksBroken(parsedText)) {
      const pdfParse = getPdfParse();
      if (typeof pdfParse === 'function') {
        const parsed = await pdfParse(buffer);
        const legacyText = normalizeUrduText(parsed?.text || '');
        if (legacyText.length > parsedText.length) parsedText = legacyText;
      }
    }

    // FINAL FALLBACK: Raw Operator Heuristic (Last resort)
    if (!parsedText || looksBroken(parsedText)) {
      const heuristic = extractPdfTextHeuristic(buffer);
      if (heuristic.length > (parsedText?.length || 0)) {
        parsedText = normalizeUrduText(heuristic);
      }
    }

    // FINAL DEBUG LOG
    if (parsedText && parsedText.trim().length > 0) {
      console.log(`✅ EXTRACTION SUCCESS [${filePath.split('/').pop()}]: ${parsedText.length} chars found.`);
      console.log(`SAMPLE: ${parsedText.slice(0, 150).replace(/\n/g, ' ')}...`);
    } else {
      console.warn(`❌ EXTRACTION EMPTY [${filePath.split('/').pop()}]. Possible image-only PDF or empty file.`);
    }

    return parsedText || '';
  } catch (err) {
    console.error('Extraction master error:', err);
    return '';
  }
}

/**
 * Function: askGroq
 * Purpose: Sends a prompt to the Groq AI (Llama 3) and returns the text response.
 * Why: This is how our chatbot "thinks" and generates answers.
 */
async function askGroq(prompt, systemMessage = 'You are a professional academic assistant.', temperature = 0.5) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  try {
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
        messages: [
          { role: 'system', content: systemMessage },
          { role: 'user', content: prompt },
        ],
        temperature: temperature,
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.choices?.[0]?.message?.content || null;
  } catch (err) {
    console.error('Groq Error:', err);
    return null;
  }
}

/**
 * Function: askGemini
 * Purpose: Uses Google Gemini for Native PDF understanding and high-quality Urdu.
 * Can now handle multiple PDF buffers for multi-document RAG.
 */
async function askGemini(prompt, systemMessage = '', pdfBuffers = null) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
      model: "gemini-2.5-flash",
      systemInstruction: systemMessage
    });

    const parts = [{ text: prompt }];

    if (pdfBuffers) {
      const buffers = Array.isArray(pdfBuffers) ? pdfBuffers : [pdfBuffers];
      for (const buffer of buffers) {
        if (buffer) {
          parts.push({
            inlineData: {
              data: buffer.toString('base64'),
              mimeType: 'application/pdf'
            }
          });
        }
      }
    }

    const result = await model.generateContent(parts);
    const response = await result.response;
    return response.text();
  } catch (err) {
    console.error('Gemini Error:', err);
    return null;
  }
}

/**
 * Function: looksLikeNoAnswer
 * Purpose: A "Safety Guard" that checks if the AI's response is actually an error message 
 * or an admission of ignorance (e.g., "I don't know").
 * Why: If this returns true, we trigger the "Ask Admin" workflow.
 */
function looksLikeNoAnswer(text) {
  const normalized = (text || '').toLowerCase();
  if (!normalized) return true;

  const markers = [
    'image-only',
    'scanned file',
    'unreadable',
    'no readable text extracted',
    'i could not confidently answer',
    "i don't have this answer",
    'i do not have this answer',
    'not enough information',
    'cannot find',
    'unable to answer',
    'i cannot provide',
    'does not provide',
    'is not mentioned',
    'does not mention',
    'out of context',
    'not in the text',
    'not in the provided note',
    'i cannot find the answer',
    'i can only answer',
  ];
  return markers.some((token) => normalized.includes(token));
}

module.exports = async function handler(req, res) {
  try {
    const { supabaseAdmin, supabasePublic } = getSupabaseClients();
    const rawPath = req.query.path;
    const routePath = (Array.isArray(rawPath) ? rawPath.join('/') : rawPath || '').replace(/^\/+/, '');
    const parts = routePath.split('/').filter(Boolean);

    if (parts.length === 0) return sendJson(res, 404, { error: 'Not found' });

    // Auth routes
    if (parts[0] === 'auth') {
      if (parts[1] === 'signup' && req.method === 'POST') {
        const body = await parseBody(req);
        const { email, password, firstName, lastName, role, class_name } = body;
        if (!email || !password || !firstName || !lastName || !role) {
          return sendJson(res, 400, { error: 'Missing required fields' });
        }

        // Use supabasePublic.auth.signUp so Supabase sends an OTP email automatically
        const { data: signUpData, error: signUpError } = await supabasePublic.auth.signUp({
          email,
          password,
          options: {
            data: { firstName, lastName, role, class_name: role === 'Student' ? class_name || null : null },
          },
        });
        if (signUpError) {
          return sendJson(res, 400, { error: signUpError.message });
        }

        // Supabase will send an OTP to the email; tell the client to show the OTP screen
        return sendJson(res, 200, {
          requireOtp: true,
          email,
          message: 'A verification code has been sent to your email. Please check your inbox.',
        });
      }

      // ── Verify OTP ─────────────────────────────────────────────────────────────
      if (parts[1] === 'verify-otp' && req.method === 'POST') {
        const body = await parseBody(req);
        const { email, otp, firstName, lastName, role, class_name } = body;
        if (!email || !otp) {
          return sendJson(res, 400, { error: 'Email and OTP are required' });
        }

        const { data: verifyData, error: verifyError } = await supabasePublic.auth.verifyOtp({
          email,
          token: otp,
          type: 'signup',
        });
        if (verifyError || !verifyData?.session || !verifyData?.user) {
          return sendJson(res, 400, { error: verifyError?.message || 'Invalid or expired OTP' });
        }

        // Create/upsert the profile after successful OTP verification
        const meta = verifyData.user.user_metadata || {};
        const profilePayload = {
          id: verifyData.user.id,
          email,
          first_name: firstName || meta.firstName || '',
          last_name: lastName || meta.lastName || '',
          role: role || meta.role || 'Student',
          class_name: (role || meta.role) === 'Student' ? (class_name || meta.class_name || null) : null,
        };
        const { error: profileError } = await supabaseAdmin.from('profiles').upsert(profilePayload);
        if (profileError) return sendJson(res, 400, { error: profileError.message });

        return sendJson(res, 201, {
          access: verifyData.session.access_token,
          refresh: verifyData.session.refresh_token,
          user: {
            email,
            firstName: profilePayload.first_name,
            lastName: profilePayload.last_name,
            role: profilePayload.role,
            class_name: profilePayload.class_name,
          },
        });
      }

      if (parts[1] === 'login' && req.method === 'POST') {
        const body = await parseBody(req);
        const { email, password } = body;
        if (!email || !password) return sendJson(res, 400, { error: 'Email and password required' });

        const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password });
        if (error) {
          // Provide more specific feedback for common Supabase errors
          let msg = error.message;
          if (msg.includes('Email not confirmed')) msg = 'Please verify your email address before signing in.';
          if (msg.includes('Invalid login credentials')) msg = 'Invalid email or password. Please try again.';
          return sendJson(res, 401, { error: msg });
        }
        if (!data?.session || !data?.user) return sendJson(res, 401, { error: 'Session creation failed' });

        const { data: profile } = await supabasePublic
          .from('profiles')
          .select('*')
          .eq('id', data.user.id)
          .single();

        return sendJson(res, 200, {
          access: data.session.access_token,
          refresh: data.session.refresh_token,
          user: {
            email: data.user.email,
            firstName: profile?.first_name || '',
            lastName: profile?.last_name || '',
            role: profile?.role || 'Student',
            class_name: profile?.class_name || null,
          },
        });
      }

      if (parts[1] === 'logout' && req.method === 'POST') return sendJson(res, 200, { ok: true });
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'profile') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;

      if (req.method === 'GET') {
        return sendJson(res, 200, {
          user: {
            email: auth.profile?.email || auth.user.email,
            firstName: auth.profile?.first_name || '',
            lastName: auth.profile?.last_name || '',
            role: auth.profile?.role || 'Student',
            class_name: auth.profile?.class_name || null,
          },
        });
      }

      if (req.method === 'PATCH') {
        const body = await parseBody(req);
        const { firstName, lastName, class_name, password } = body;
        const updates = {};
        if (typeof firstName === 'string') updates.first_name = firstName;
        if (typeof lastName === 'string') updates.last_name = lastName;
        if (typeof class_name === 'string') updates.class_name = class_name || null;
        if (Object.keys(updates).length) {
          updates.updated_at = new Date().toISOString();
          const { error } = await supabaseAdmin.from('profiles').update(updates).eq('id', auth.user.id);
          if (error) return sendJson(res, 400, { error: error.message });
        }
        if (password) {
          const { error: pwdError } = await supabaseAdmin.auth.admin.updateUserById(auth.user.id, { password });
          if (pwdError) return sendJson(res, 400, { error: pwdError.message });
        }
        const { data: profile, error } = await supabaseAdmin.from('profiles').select('*').eq('id', auth.user.id).single();
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(res, 200, {
          user: {
            email: profile.email,
            firstName: profile.first_name,
            lastName: profile.last_name,
            role: profile.role,
            class_name: profile.class_name,
          },
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'notes') {
      if (parts[1] === 'upload') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;
        const { fields, files } = await parseForm(req);
        const title = getField(fields, 'title');
        const subject = getField(fields, 'subject');
        const class_name = getField(fields, 'class_name');
        const file = getFile(files, 'file');
        if (!title || !subject || !class_name || !file) return sendJson(res, 400, { error: 'Missing required fields' });
        const ext = path.extname(file.originalFilename || '.pdf');
        const storagePath = `${auth.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
        const buffer = await readUploadedFile(file);
        const { error: uploadErr } = await supabaseAdmin.storage.from('notes').upload(storagePath, buffer, {
          contentType: file.mimetype || 'application/pdf',
          upsert: false,
        });
        if (uploadErr) return sendJson(res, 400, { error: uploadErr.message });
        const { data, error } = await supabaseAdmin
          .from('notes')
          .insert({ title, subject, class_name, file_path: storagePath, uploaded_by: auth.user.id })
          .select('*')
          .single();
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(res, 201, {
          id: data.id,
          title: data.title,
          subject: data.subject,
          class_name: data.class_name,
          file: `/api/files/notes/${encodeURIComponent(data.file_path)}`,
          created_at: data.created_at,
          updated_at: data.updated_at,
        });
      }

      if (parts.length === 1 && req.method === 'GET') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
        if (!auth) return;
        const { class_name, subject } = req.query || {};
        let query = supabaseAdmin.from('notes').select('*').order('created_at', { ascending: false });
        if (auth.profile?.role !== 'Admin' && auth.profile?.class_name) query = query.eq('class_name', auth.profile.class_name);
        if (class_name) query = query.eq('class_name', class_name);
        if (subject) query = query.eq('subject', subject);
        const { data, error } = await query;
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(
          res,
          200,
          (data || []).map((row) => ({
            id: row.id,
            title: row.title,
            subject: row.subject,
            class_name: row.class_name,
            file: `/api/files/notes/${encodeURIComponent(row.file_path)}`,
            created_at: row.created_at,
            updated_at: row.updated_at,
          }))
        );
      }

      if (parts.length === 2) {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;
        const id = parts[1];
        const { data: existing } = await supabaseAdmin.from('notes').select('*').eq('id', id).single();
        if (!existing) return sendJson(res, 404, { error: 'Note not found' });

        if (req.method === 'DELETE') {
          if (existing.file_path) await supabaseAdmin.storage.from('notes').remove([existing.file_path]);
          const { error } = await supabaseAdmin.from('notes').delete().eq('id', id);
          if (error) return sendJson(res, 400, { error: error.message });
          return res.status(204).end();
        }

        if (req.method === 'PUT') {
          const { fields, files } = await parseForm(req);
          const title = getField(fields, 'title') || existing.title;
          const subject = getField(fields, 'subject') || existing.subject;
          const class_name = getField(fields, 'class_name') || existing.class_name;
          const file = getFile(files, 'file');
          let file_path = existing.file_path;
          if (file) {
            const ext = path.extname(file.originalFilename || '.pdf');
            file_path = `${auth.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
            const buffer = await readUploadedFile(file);
            const { error: uploadErr } = await supabaseAdmin.storage.from('notes').upload(file_path, buffer, {
              contentType: file.mimetype || 'application/pdf',
              upsert: false,
            });
            if (uploadErr) return sendJson(res, 400, { error: uploadErr.message });
            if (existing.file_path) await supabaseAdmin.storage.from('notes').remove([existing.file_path]);
          }
          const { data, error } = await supabaseAdmin
            .from('notes')
            .update({ title, subject, class_name, file_path, updated_at: new Date().toISOString() })
            .eq('id', id)
            .select('*')
            .single();
          if (error) return sendJson(res, 400, { error: error.message });
          return sendJson(res, 200, {
            id: data.id,
            title: data.title,
            subject: data.subject,
            class_name: data.class_name,
            file: `/api/files/notes/${encodeURIComponent(data.file_path)}`,
            created_at: data.created_at,
            updated_at: data.updated_at,
          });
        }
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'past-papers') {
      if (parts[1] === 'upload') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;
        const { fields, files } = await parseForm(req);
        const title = getField(fields, 'title');
        const subject = getField(fields, 'subject');
        const class_name = getField(fields, 'class_name');
        const year = getField(fields, 'year');
        const exam_type = getField(fields, 'exam_type') || 'Board';
        const file = getFile(files, 'file');
        if (!title || !subject || !class_name || !year || !file) return sendJson(res, 400, { error: 'Missing required fields' });
        const ext = path.extname(file.originalFilename || '.pdf');
        const storagePath = `${auth.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
        const buffer = await readUploadedFile(file);
        const { error: uploadErr } = await supabaseAdmin.storage.from('past-papers').upload(storagePath, buffer, {
          contentType: file.mimetype || 'application/pdf',
          upsert: false,
        });
        if (uploadErr) return sendJson(res, 400, { error: uploadErr.message });
        const { data, error } = await supabaseAdmin
          .from('past_papers')
          .insert({ title, subject, class_name, year, exam_type, file_path: storagePath, uploaded_by: auth.user.id })
          .select('*')
          .single();
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(res, 201, {
          id: data.id,
          title: data.title,
          subject: data.subject,
          class_name: data.class_name,
          year: data.year,
          exam_type: data.exam_type,
          file: `/api/files/past-papers/${encodeURIComponent(data.file_path)}`,
          created_at: data.created_at,
          updated_at: data.updated_at,
        });
      }

      if (parts.length === 1 && req.method === 'GET') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
        if (!auth) return;
        const { class_name, subject, year } = req.query || {};
        let query = supabaseAdmin.from('past_papers').select('*').order('created_at', { ascending: false });
        if (auth.profile?.role?.toLowerCase() !== 'admin' && auth.profile?.class_name) query = query.eq('class_name', auth.profile.class_name);
        if (class_name) query = query.eq('class_name', class_name);
        if (subject) query = query.eq('subject', subject);
        if (year) query = query.eq('year', year);
        const { data, error } = await query;
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(
          res,
          200,
          (data || []).map((row) => ({
            id: row.id,
            title: row.title,
            subject: row.subject,
            class_name: row.class_name,
            year: row.year,
            exam_type: row.exam_type,
            file: `/api/files/past-papers/${encodeURIComponent(row.file_path)}`,
            created_at: row.created_at,
            updated_at: row.updated_at,
          }))
        );
      }

      if (parts.length === 2) {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;
        const id = parts[1];
        const { data: existing } = await supabaseAdmin.from('past_papers').select('*').eq('id', id).single();
        if (!existing) return sendJson(res, 404, { error: 'Past paper not found' });
        if (req.method === 'DELETE') {
          if (existing.file_path) await supabaseAdmin.storage.from('past-papers').remove([existing.file_path]);
          const { error } = await supabaseAdmin.from('past_papers').delete().eq('id', id);
          if (error) return sendJson(res, 400, { error: error.message });
          return res.status(204).end();
        }
        if (req.method === 'PUT') {
          const { fields, files } = await parseForm(req);
          const title = getField(fields, 'title') || existing.title;
          const subject = getField(fields, 'subject') || existing.subject;
          const class_name = getField(fields, 'class_name') || existing.class_name;
          const year = getField(fields, 'year') || existing.year;
          const exam_type = getField(fields, 'exam_type') || existing.exam_type;
          const file = getFile(files, 'file');
          let file_path = existing.file_path;
          if (file) {
            const ext = path.extname(file.originalFilename || '.pdf');
            file_path = `${auth.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
            const buffer = await readUploadedFile(file);
            const { error: uploadErr } = await supabaseAdmin.storage.from('past-papers').upload(file_path, buffer, {
              contentType: file.mimetype || 'application/pdf',
              upsert: false,
            });
            if (uploadErr) return sendJson(res, 400, { error: uploadErr.message });
            if (existing.file_path) await supabaseAdmin.storage.from('past-papers').remove([existing.file_path]);
          }
          const { data, error } = await supabaseAdmin
            .from('past_papers')
            .update({ title, subject, class_name, year, exam_type, file_path, updated_at: new Date().toISOString() })
            .eq('id', id)
            .select('*')
            .single();
          if (error) return sendJson(res, 400, { error: error.message });
          return sendJson(res, 200, {
            id: data.id,
            title: data.title,
            subject: data.subject,
            class_name: data.class_name,
            year: data.year,
            exam_type: data.exam_type,
            file: `/api/files/past-papers/${encodeURIComponent(data.file_path)}`,
            created_at: data.created_at,
            updated_at: data.updated_at,
          });
        }
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'chat') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;
      if (parts[1] === 'sessions' && parts.length === 2) {
        if (req.method === 'GET') {
          const { data, error } = await supabaseAdmin
            .from('chat_sessions')
            .select('*')
            .eq('user_id', auth.user.id)
            .order('updated_at', { ascending: false });
          if (error) return sendJson(res, 400, { error: error.message });

          const ids = (data || []).map((s) => s.id);
          let lastMap = {};
          if (ids.length) {
            const { data: msgs } = await supabaseAdmin
              .from('chat_messages')
              .select('*')
              .in('session_id', ids)
              .order('created_at', { ascending: false });
            (msgs || []).forEach((m) => {
              if (!lastMap[m.session_id]) lastMap[m.session_id] = m;
            });
          }
          return sendJson(
            res,
            200,
            (data || []).map((s) => ({
              id: s.id,
              title: s.title,
              mode: s.mode,
              created_at: s.created_at,
              updated_at: s.updated_at,
              last_message: lastMap[s.id]?.content?.slice(0, 80) || '',
              message_count: 0,
            }))
          );
        }

        if (req.method === 'POST') {
          const body = await parseBody(req);
          const { title = 'New Chat', mode = 'GENERAL' } = body;
          const { data, error } = await supabaseAdmin
            .from('chat_sessions')
            .insert({ user_id: auth.user.id, title, mode })
            .select('*')
            .single();
          if (error) return sendJson(res, 400, { error: error.message });
          return sendJson(res, 201, data);
        }
      }

      if (parts[1] === 'sessions' && parts.length === 3) {
        const id = parts[2];
        const { data: session, error } = await supabaseAdmin
          .from('chat_sessions')
          .select('*')
          .eq('id', id)
          .eq('user_id', auth.user.id)
          .single();
        if (error || !session) return sendJson(res, 404, { error: 'Session not found' });
        if (req.method === 'GET') {
          const { data: messages } = await supabaseAdmin
            .from('chat_messages')
            .select('*')
            .eq('session_id', id)
            .order('created_at', { ascending: true });
          return sendJson(res, 200, { ...session, messages: messages || [] });
        }
        if (req.method === 'DELETE') {
          await supabaseAdmin.from('chat_messages').delete().eq('session_id', id);
          await supabaseAdmin.from('chat_sessions').delete().eq('id', id);
          return res.status(204).end();
        }
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'chatbot' && req.method === 'POST') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;
      const body = await parseBody(req);
      const { message, mode = 'GENERAL', selected_note_ids = [], session_id = null } = body;
      if (!message?.trim()) return sendJson(res, 400, { error: 'Message is required' });
      const normalizedMode = typeof mode === 'string' ? mode.toUpperCase() : 'GENERAL';
      const selectedNoteIds = Array.from(
        new Set(
          (Array.isArray(selected_note_ids)
            ? selected_note_ids
            : typeof selected_note_ids === 'string' && selected_note_ids.trim()
              ? [selected_note_ids.trim()]
              : []
          )
            .map((v) => (typeof v === 'string' ? v.trim() : String(v || '').trim()))
            .filter(Boolean)
        )
      );

      let session = null;
      if (session_id) {
        const { data } = await supabaseAdmin
          .from('chat_sessions')
          .select('*')
          .eq('id', session_id)
          .eq('user_id', auth.user.id)
          .single();
        session = data;
      }
      if (!session) {
        const { data } = await supabaseAdmin
          .from('chat_sessions')
          .insert({ user_id: auth.user.id, mode: normalizedMode, title: message.slice(0, 80) })
          .select('*')
          .single();
        session = data;
      }
      await supabaseAdmin.from('chat_messages').insert({ session_id: session.id, role: 'user', content: message });

      let contextBlock = '';
      let allSelectedNotesUnreadable = false;
      let readableNotesCount = 0;
      let firstReadableSnippet = '';
      let selectedNoteTitles = [];
      let pdfBuffers = [];
      if (normalizedMode === 'RAG' && selectedNoteIds.length > 0) {
        let notesQuery = supabaseAdmin.from('notes').select('*').in('id', selectedNoteIds);
        if (auth.profile?.role?.toLowerCase() !== 'admin' && auth.profile?.class_name) {
          notesQuery = notesQuery.eq('class_name', auth.profile.class_name);
        }
        const { data: selectedNotes, error: notesError } = await notesQuery;
        if (notesError) return sendJson(res, 400, { error: notesError.message });

        if (selectedNotes && selectedNotes.length > 0) {
          const noteSummaries = [];
          for (const note of selectedNotes) {
            console.log(`🔍 RAG: Fetching and Extracting [${note.title}]...`);
            try {
              const extractedText = await extractPdfTextFromStorage(supabaseAdmin, 'notes', note.file_path);
              const snippet = extractedText.slice(0, 15000); // Robust limit

              if (snippet.trim()) {
                readableNotesCount++;
                if (!firstReadableSnippet) firstReadableSnippet = snippet.trim();
              }

              selectedNoteTitles.push(note.title);
              noteSummaries.push(
                `--- Note: ${note.title} (${note.subject}, ${note.class_name}) ---\n` +
                (snippet || '[No readable text extracted. This file may be image-only/scanned.]')
              );

              // Also keep buffer for Gemini Vision fallback
              const { data: bufferData } = await supabaseAdmin.storage.from('notes').download(note.file_path);
              if (bufferData) {
                pdfBuffers.push(Buffer.from(await bufferData.arrayBuffer()));
              }
            } catch (err) {
              console.error(`❌ RAG: Could not process note ${note.title}`, err);
            }
          }

          // Build context block — for handwritten/scanned PDFs, tell Gemini to use vision
          if (readableNotesCount === 0 && pdfBuffers.length > 0) {
            // ALL notes are image-only (handwritten/scanned) → vision-only mode
            contextBlock = [
              'IMPORTANT: No machine-readable text could be extracted from the selected notes.',
              'The PDF files have been attached as images. You MUST use your vision capabilities to READ the PDF pages directly.',
              'These notes are likely handwritten in Urdu Nastaliq script or scanned images.',
              'Read every page carefully, then answer the student question based on what you see.',
              `Selected notes metadata:\n${selectedNoteTitles.map(t => `- ${t}`).join('\n')}`,
            ].join('\n\n');
          } else {
            contextBlock = [
              'Use ONLY the provided selected note content.',
              'If the selected note has no readable text, use the attached PDF images to read the content visually.',
              `Selected notes metadata:\n${selectedNoteTitles.map(t => `- ${t}`).join('\n')}`,
              `Extracted note content:\n${noteSummaries.join('\n\n')}`,
            ].join('\n\n');
          }
        }

        allSelectedNotesUnreadable = (selectedNoteIds.length > 0 && readableNotesCount === 0 && pdfBuffers.length === 0);
        console.log(`📊 RAG Summary: ${readableNotesCount} notes extracted, ${pdfBuffers.length} buffers ready, allUnreadable=${allSelectedNotesUnreadable}`);
      }

      if (normalizedMode === 'RAG' && selectedNoteIds.length === 0) {
        const reply = 'Please select a note before asking a question in RAG mode.';
        await supabaseAdmin.from('chat_messages').insert({ session_id: session.id, role: 'assistant', content: reply });
        await supabaseAdmin.from('chat_sessions').update({ updated_at: new Date().toISOString() }).eq('id', session.id);
        return sendJson(res, 200, { session_id: session.id, reply, sources: [], unanswered: false });
      }

      const { data: globalKb } = await supabaseAdmin
        .from('student_queries')
        .select('question, admin_answer')
        .eq('status', 'resolved')
        .order('updated_at', { ascending: false })
        .limit(10);

      let kbContext = '';
      if (globalKb && globalKb.length > 0) {
        kbContext = 'Global Knowledge Base (Admin verified answers):\n' +
          globalKb.map(q => `Q: ${q.question}\nA: ${q.admin_answer}`).join('\n\n');
      }

      let prompt;
      if (normalizedMode === 'RAG') {
        // Detect Urdu from BOTH extracted text AND the student's question
        const isUrdu = containsUrdu(contextBlock) || containsUrdu(message);
        const isVisionOnly = (readableNotesCount === 0 && pdfBuffers.length > 0);

        prompt = [
          '--- SECTION 1: SELECTED NOTE CONTENT (SOURCE) ---',
          contextBlock || '[No note content provided]',
          '',
          '--- SECTION 2: INSTRUCTIONS ---',
          '1. You are a helpful study assistant. Use the provided note content in Section 1 as your primary source.',
          '2. Answer the student question accurately based on the notes.',
          '3. If the information is present but phrased differently, you SHOULD still answer. Do not be overly literal.',
          '4. BE CONCISE. Provide direct, helpful answers. Avoid unnecessary filler.',
          '5. IF THE ANSWER IS ABSOLUTELY NOT IN SECTION 1 or the Knowledge Base, say: "I cannot find the answer in the provided note."',
          '6. For Urdu: Maintain the original terminology used in the notes.',
          '7. Preserve original script (Urdu/English).',
          isUrdu ? '8. You are acting as a bilingual Urdu-English academic assistant. The notes may be in Urdu Nastaliq handwriting.' : '',
          isVisionOnly ? '9. CRITICAL: The text extraction failed. You MUST read the attached PDF pages using your vision. Look at every page image carefully.' : '',
          '',
          '--- SECTION 3: VERIFIED KNOWLEDGE BASE ---',
          kbContext || '[No previous answers]',
          '',
          `Student Question: ${message}`,
        ].join('\n');
      } else {
        prompt = [
          'You are a helpful study assistant.',
          kbContext ? `\n${kbContext}\n` : '',
          'Student question:',
          message,
          '',
          'Answer in a concise study-friendly way. Use the Global Knowledge Base if it contains relevant information, otherwise use your general knowledge.',
        ].join('\n');
      }

      let reply = null;
      if (normalizedMode === 'RAG' && readableNotesCount > 0 && isGenericDocumentSummaryRequest(message)) {
        const summary = summarizeExtractedText(firstReadableSnippet);
        if (summary) {
          const noteName = selectedNoteTitles[0] ? ` "${selectedNoteTitles[0]}"` : '';
          reply = `Here is a concise summary from the selected note${noteName}:\n\n${summary}\n\nIf you want, I can also provide this as:\n- 5 bullet key points\n- simple explanation for class 9\n- MCQs with answers`;
        }
      }
      if (!reply) {
        if (normalizedMode === 'RAG' && (readableNotesCount > 0 || pdfBuffers.length > 0)) {
          const isUrdu = containsUrdu(contextBlock) || containsUrdu(message);
          const isVisionOnly = (readableNotesCount === 0 && pdfBuffers.length > 0);

          if (isUrdu || isVisionOnly) {
            // GEMINI NATIVE PDF + VISION MODE (High Accuracy + Urdu Handwriting)
            const ragSystemMsg = [
              'You are a professional academic assistant for Pakistani matric students.',
              'You have been provided with PDF documents.',
              isVisionOnly
                ? 'CRITICAL: The text extraction failed completely. You MUST use your vision to read the attached PDF page images directly. The notes are likely handwritten in Urdu Nastaliq script.'
                : 'You have been provided with both extracted text and the original PDF documents.',
              '1. Answer based ONLY on the provided notes and the verified Knowledge Base.',
              '2. If the answer is in the notes (whether in extracted text or visible in the PDF images), provide it clearly.',
              '3. Preserve original script — if the notes are in Urdu, answer in Urdu. If English, answer in English.',
              '4. You can read Urdu Nastaliq handwriting from PDF images. Look at every page carefully.',
              '5. If the answer is NOT in the notes, say: "I cannot find the answer in the provided note."'
            ].join(' ');

            // Pass BOTH the extracted text (in prompt) and the PDF buffers
            const geminiPrompt = isVisionOnly
              ? `The attached PDF pages contain handwritten/scanned notes. Please read them visually and answer this question:\n\n${message}`
              : `EXTRACTED TEXT FROM NOTES:\n${contextBlock}\n\nSTUDENT QUESTION: ${message}`;

            console.log(`🤖 Gemini RAG: visionOnly=${isVisionOnly}, buffers=${pdfBuffers.length}, textChars=${contextBlock.length}`);
            const response = await askGemini(geminiPrompt, ragSystemMsg, pdfBuffers);
            if (response) {
              reply = response;
            }
          } else {
            // GROQ RAG MODE (Fast English Text Mode)
            console.log(`⚡ Groq RAG: Fast English Text Mode`);
            const ragSystemMsg = 'You are a professional academic assistant. Use ONLY the provided notes to answer. If it is not in the notes, say "I cannot find the answer in the provided note."';
            const response = await askGroq(prompt, ragSystemMsg, 0.4);
            if (response) {
              reply = response;
            }
          }
        } else {
          // GENERAL MODE or RAG Fallback (Fast Groq)
          const generalSystemMsg = 'You are a helpful study assistant.';
          reply = await askGroq(prompt, generalSystemMsg, 0.7);
        }
      }

      let unanswered = allSelectedNotesUnreadable;
      if (!reply) {
        reply = 'I could not confidently answer that right now. You can submit this query for admin review.';
        unanswered = true;
      }

      // Final Check: If Gemini said "no answer" but we have text, try one last time with a very flexible prompt
      if (normalizedMode === 'RAG' && readableNotesCount > 0 && looksLikeNoAnswer(reply)) {
        const finalTryPrompt = [
          '--- NOTE CONTENT ---',
          contextBlock,
          '',
          '--- STUDENT QUESTION ---',
          message,
          '',
          'INSTRUCTION: The previous AI attempt failed to find an answer. Check again carefully.',
          'Look for related concepts, paraphrased content, or partial matches.',
          'If the information exists in any form in the notes, summarize it for the student.',
          'If it really is not there, then say "I cannot find the answer in the provided note."',
        ].join('\n');

        const retry = await askGroq(finalTryPrompt, 'You are a helpful academic tutor.', 0.4);
        if (retry && !looksLikeNoAnswer(retry)) {
          reply = retry;
        }
      }



      if (looksLikeNoAnswer(reply)) {
        unanswered = true;
      } else {
        // If the AI actually gave a real answer (even via general knowledge), it's not "unanswered"
        unanswered = false;
      }
      await supabaseAdmin.from('chat_messages').insert({ session_id: session.id, role: 'assistant', content: reply });
      await supabaseAdmin.from('chat_sessions').update({ updated_at: new Date().toISOString() }).eq('id', session.id);
      return sendJson(res, 200, { session_id: session.id, reply, sources: [], unanswered });
    }

    if (parts[0] === 'queries') {
      if (parts[1] === 'submit' && req.method === 'POST') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
        if (!auth) return;
        const body = await parseBody(req);
        const { question, student_email } = body;
        if (!question) return sendJson(res, 400, { error: 'Question is required' });
        const payload = {
          student_id: auth.user.id,
          student_email: student_email || auth.user.email,
          class_name: auth.profile?.class_name || null,
          question,
          status: 'pending',
        };
        const { data, error } = await supabaseAdmin.from('student_queries').insert(payload).select('*').single();
        if (error) return sendJson(res, 400, { error: error.message });
        return sendJson(res, 201, {
          ...data,
          student: data.student_id,
          student_name: `${auth.profile?.first_name || ''} ${auth.profile?.last_name || ''}`.trim() || 'Student',
        });
      }

      if (parts.length === 1 && req.method === 'GET') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
        if (!auth) return;
        let query = supabaseAdmin.from('student_queries').select('*').order('created_at', { ascending: false });
        if (auth.profile?.role?.toLowerCase() !== 'admin') {
          query = query.eq('student_id', auth.user.id);
        } else if (req.query.status) {
          query = query.eq('status', req.query.status);
        }
        const { data, error } = await query;
        if (error) return sendJson(res, 400, { error: error.message });
        const rows = data || [];
        const ids = [...new Set(rows.map((r) => r.student_id).filter(Boolean))];
        let profileMap = {};
        if (ids.length) {
          const { data: profiles } = await supabaseAdmin.from('profiles').select('id,first_name,last_name').in('id', ids);
          (profiles || []).forEach((p) => {
            profileMap[p.id] = `${p.first_name || ''} ${p.last_name || ''}`.trim();
          });
        }
        return sendJson(
          res,
          200,
          rows.map((r) => ({
            ...r,
            student: r.student_id,
            student_name: profileMap[r.student_id] || 'Student',
          }))
        );
      }

      if (parts.length === 3 && parts[2] === 'resolve' && req.method === 'PATCH') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;
        const body = await parseBody(req);
        const { admin_answer } = body;
        if (!admin_answer) return sendJson(res, 400, { error: 'Answer is required' });
        const { data, error } = await supabaseAdmin
          .from('student_queries')
          .update({
            admin_answer,
            status: 'resolved',
            resolved_by: auth.user.id,
            updated_at: new Date().toISOString(),
          })
          .eq('id', parts[1])
          .select('*')
          .single();
        if (error || !data) return sendJson(res, 404, { error: error?.message || 'Query not found' });

        // ── Send email notification to the student ───────────────────────────────
        if (data.student_email && process.env.SMTP_USER && process.env.SMTP_PASS) {
          try {
            await smtpTransporter.sendMail({
              from: `"StudySphere" <${FROM_EMAIL}>`,
              to: data.student_email,
              subject: 'Your query has been answered! - StudySphere',
              html: [
                '<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:12px">',
                '  <h2 style="color:#0f172a;margin:0 0 16px">Your Query Has Been Answered</h2>',
                '  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin-bottom:16px">',
                '    <p style="color:#64748b;font-size:13px;margin:0 0 4px">Your Question:</p>',
                `    <p style="color:#0f172a;font-size:15px;margin:0">${data.question || ''}</p>`,
                '  </div>',
                '  <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:16px">',
                '    <p style="color:#15803d;font-size:13px;margin:0 0 4px">Admin\'s Answer:</p>',
                `    <p style="color:#0f172a;font-size:15px;margin:0">${admin_answer}</p>`,
                '  </div>',
                '  <p style="color:#94a3b8;font-size:12px;margin:20px 0 0;text-align:center">StudySphere &mdash; Your Matric Preparation Companion</p>',
                '</div>',
              ].join('\n'),
            });
          } catch (emailErr) {
            console.error('Failed to send query-resolved email:', emailErr?.message || emailErr);
            // Email failure should not block the API response
          }
        }

        return sendJson(res, 200, { ...data, student: data.student_id });
      }

      if (parts.length === 3 && parts[2] === 'crawl' && req.method === 'POST') {
        const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, true);
        if (!auth) return;

        const queryId = parts[1];
        const { data: existing, error: existingError } = await supabaseAdmin
          .from('student_queries')
          .select('*')
          .eq('id', queryId)
          .single();

        if (existingError || !existing) {
          return sendJson(res, 404, { error: existingError?.message || 'Query not found' });
        }

        const spiderResult = await runQuickCrawler(existing.question);
        const { data, error } = await supabaseAdmin
          .from('student_queries')
          .update({
            spider_result: spiderResult || 'Crawler could not find a clear match.',
            updated_at: new Date().toISOString(),
          })
          .eq('id', queryId)
          .select('*')
          .single();

        if (error || !data) return sendJson(res, 400, { error: error?.message || 'Crawler update failed' });
        return sendJson(res, 200, { ...data, student: data.student_id });
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'videos' && req.method === 'GET') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;
      const q = (req.query.q || '').trim();
      if (!q) return sendJson(res, 400, { error: 'Provide ?q=' });

      // ── Step 1: Hardcoded "Forbidden" Filter ──
      const forbidden = ['adobe', 'photoshop', 'illustrator', 'gaming', 'movie', 'song', 'tutorial', 'editing', 'hack', 'crack'];
      const queryLower = q.toLowerCase();
      if (forbidden.some(word => queryLower.includes(word))) {
        return sendJson(res, 400, {
          error: 'Restricted: This search term is forbidden. Please search for academic topics only.'
        });
      }

      // ── Step 2: Mandatory Keyword Check (Class Level) ──
      const hasClass = queryLower.includes('9th') || queryLower.includes('class 9') || queryLower.includes('10th') || queryLower.includes('class 10');

      if (!hasClass) {
        return sendJson(res, 400, {
          error: "To get results, please specify your class level. Example: 'Class 9 Physics' or '10th Chemistry'."
        });
      }

      // ── Step 3: AI Gatekeeper (Third Line of Defense) ──
      const checkPrompt = `Is the following topic strictly a part of the school science or arts syllabus for Class 9 or 10? 
      Topic: "${q}". 
      Reply with "YES" ONLY if it is a core academic subject (Math, Physics, Chemistry, Bio, Computer, Urdu, English, Islam, Pak Studies).
      Reply with "NO" if it is software, tech, hobby, or entertainment.
      Answer:`;

      const isAcademic = await askGroq(checkPrompt, 'You are an extremely strict academic gatekeeper. You only allow school subjects.', 0.1);
      const cleanAnswer = (isAcademic || '').trim().toUpperCase();

      // If the AI says anything other than "YES", we block it
      if (!cleanAnswer.includes('YES') || cleanAnswer.includes('NO')) {
        return sendJson(res, 400, {
          error: 'Restricted: You can only search for Class 9 or 10 academic topics (e.g., Physics, Math, Chemistry).'
        });
      }

      const key = process.env.YOUTUBE_API_KEY;
      if (!key) return sendJson(res, 503, { error: 'YouTube API key not configured.' });
      try {
        const url = new URL('https://www.googleapis.com/youtube/v3/search');
        url.searchParams.set('part', 'snippet');

        // ── Step 3: Forced Academic Context ──
        const studentClass = auth.profile?.class_name || '9th 10th';
        const restrictedQuery = `${q} class ${studentClass} matric exam lecture pakistan`;

        url.searchParams.set('q', restrictedQuery);
        url.searchParams.set('type', 'video');
        url.searchParams.set('maxResults', '3');
        url.searchParams.set('key', key);
        url.searchParams.set('order', 'relevance');
        url.searchParams.set('videoCategoryId', '27'); // Education category
        url.searchParams.set('relevanceLanguage', 'en');
        url.searchParams.set('safeSearch', 'strict');
        const resp = await fetch(url.toString());
        if (!resp.ok) return sendJson(res, 503, { error: 'Failed to reach YouTube API.' });
        const data = await resp.json();

        // ── Step 4: Result Filtering (The Final Lock) ──
        // We only keep videos that EXPLICITLY mention the class level in the title or description
        const classKeywords = ['9th', '10th', 'class 9', 'class 10'];
        const videos = (data.items || [])
          .map((item) => ({
            id: item.id?.videoId,
            title: item.snippet?.title || '',
            channel: item.snippet?.channelTitle || '',
            description: item.snippet?.description || '',
            thumbnail: item.snippet?.thumbnails?.medium?.url || '',
            url: `https://www.youtube.com/watch?v=${item.id?.videoId}`,
            published: (item.snippet?.publishedAt || '').slice(0, 10),
          }))
          .filter((v) => {
            if (!v.id) return false;
            const textToSearch = (v.title + ' ' + v.description).toLowerCase();
            return classKeywords.some(kw => textToSearch.includes(kw));
          });

        return sendJson(res, 200, { videos, query: q });
      } catch (e) {
        return sendJson(res, 503, { error: 'Failed to reach YouTube API.' });
      }
    }

    if (parts[0] === 'generate-paper') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
      const body = await parseBody(req);
      const { past_paper_id, difficulty = 'medium', num_questions = 10 } = body;
      if (!past_paper_id) return sendJson(res, 400, { error: 'past_paper_id is required' });
      const { data: paper, error } = await supabaseAdmin.from('past_papers').select('*').eq('id', past_paper_id).single();
      if (error || !paper) return sendJson(res, 404, { error: 'Past paper not found' });

      const prompt = [
        `You are an expert exam paper setter for the ${paper.subject} subject.`,
        `Based on the typical syllabus for class ${paper.class_name}, generate a NEW ${difficulty} guess paper.`,
        `Generate exactly ${num_questions} questions.`,
        'Use clear numbered format and include a short answer key at the end.',
      ].join('\n');

      const generated = (await askGroq(prompt, 'You are an expert examiner. Generate professional practice papers.', 0.4)) || 'Could not generate paper right now.';

      if (parts[1] === 'pdf') {
        const pdf = await PDFDocument.create();
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        let page = pdf.addPage([595, 842]);
        let y = 810;
        page.drawText(sanitizeForWinAnsi(`Guess Paper - ${paper.subject} (${paper.class_name})`), { x: 40, y, size: 14, font });
        y -= 24;
        page.drawText(sanitizeForWinAnsi(`Difficulty: ${difficulty} | Questions: ${num_questions}`), { x: 40, y, size: 11, font });
        y -= 20;
        for (const line of generated.split('\n')) {
          if (y < 40) {
            page = pdf.addPage([595, 842]);
            y = 810;
          }
          page.drawText(sanitizeForWinAnsi(line.slice(0, 110)), { x: 40, y, size: 11, font });
          y -= 14;
        }
        const bytes = await pdf.save();
        const pdfBuffer = Buffer.from(bytes);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Length', pdfBuffer.length);
        res.setHeader('Content-Disposition', 'attachment; filename=\"guess-paper.pdf\"');
        res.statusCode = 200;
        res.write(pdfBuffer);
        return res.end();
      }

      return sendJson(res, 200, {
        class_name: paper.class_name,
        subject: paper.subject,
        difficulty,
        num_questions,
        generated_paper: generated,
      });
    }

    if (parts[0] === 'stats') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;

      // Count actual papers available for the student's class
      const { count: paperCount } = await supabaseAdmin
        .from('past_papers')
        .select('*', { count: 'exact', head: true })
        .eq('class_name', auth.profile?.class_name || '9th');

      // Count actual questions (user messages) across all of this student's sessions
      const { data: userSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('id')
        .eq('user_id', auth.user.id);

      const sessionIds = (userSessions || []).map(s => s.id);
      let questionCount = 0;
      if (sessionIds.length > 0) {
        const { count } = await supabaseAdmin
          .from('chat_messages')
          .select('*', { count: 'exact', head: true })
          .in('session_id', sessionIds)
          .eq('role', 'user');
        questionCount = count || 0;
      }

      return sendJson(res, 200, {
        questions: questionCount,
        papers: paperCount || 0,
        videos: 46, // Static for now as we don't have a video table
        progress: 87, // Logic for progress calculation would go here
        response_time: '2.1s'
      });
    }

    if (parts[0] === 'files' && req.method === 'GET') {
      const auth = await getAuthContext(req, res, supabaseAdmin, supabasePublic, false);
      if (!auth) return;
      const bucket = parts[1];
      const filePath = decodeURIComponent(parts.slice(2).join('/'));
      if (!bucket || !filePath) return sendJson(res, 400, { error: 'Missing file path' });
      const { data, error } = await supabaseAdmin.storage.from(bucket).download(filePath);
      if (error || !data) return sendJson(res, 404, { error: 'File not found' });
      const arrayBuffer = await data.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const contentType = (data.type && data.type !== 'application/octet-stream')
        ? data.type
        : getMimeType(filePath);
      const fileName = filePath.split('/').pop() || 'file';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('Content-Disposition', `inline; filename=\"${fileName}\"`);
      res.statusCode = 200;
      res.write(buffer);
      return res.end();
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('api index error:', err);
    return sendJson(res, 500, { error: err?.message || 'Internal server error' });
  }
};

module.exports.config = { api: { bodyParser: false } };
