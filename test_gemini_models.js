/**
 * Quick test: List all available Gemini models for your API key
 * and check if 2.0 Flash, Flash Lite, or 2.5 Flash are accessible.
 */
require('dotenv').config({ path: '.env.local' });
const { GoogleGenerativeAI } = require('@google/generative-ai');

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('❌ GEMINI_API_KEY not found in .env.local');
  process.exit(1);
}

async function main() {
  console.log('🔑 Using API key:', API_KEY.slice(0, 10) + '...');
  console.log('');

  // Method 1: Direct REST call to list models
  console.log('=== LISTING ALL AVAILABLE MODELS ===\n');
  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${API_KEY}`
    );
    const data = await resp.json();

    if (data.error) {
      console.error('API Error:', data.error.message);
      return;
    }

    const models = (data.models || [])
      .filter(m => m.name.includes('gemini'))
      .sort((a, b) => a.name.localeCompare(b.name));

    console.log(`Found ${models.length} Gemini models:\n`);
    for (const m of models) {
      const methods = (m.supportedGenerationMethods || []).join(', ');
      console.log(`  📌 ${m.name}`);
      console.log(`     Display: ${m.displayName}`);
      console.log(`     Methods: ${methods}`);
      console.log('');
    }
  } catch (err) {
    console.error('Failed to list models:', err.message);
  }

  // Method 2: Try specific models we care about
  console.log('\n=== TESTING SPECIFIC MODELS ===\n');
  const testModels = [
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.5-flash-preview-05-20',
    'gemini-2.5-flash',
    'gemini-1.5-flash',
    'gemini-1.5-pro',
  ];

  const genAI = new GoogleGenerativeAI(API_KEY);

  for (const modelName of testModels) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName });
      const result = await model.generateContent('Say "hello" in one word.');
      const text = result.response.text();
      console.log(`  ✅ ${modelName} — WORKS! Response: "${text.trim().slice(0, 50)}"`);
    } catch (err) {
      const msg = err.message || '';
      if (msg.includes('not found') || msg.includes('404')) {
        console.log(`  ❌ ${modelName} — NOT AVAILABLE`);
      } else if (msg.includes('permission') || msg.includes('403')) {
        console.log(`  🔒 ${modelName} — NO PERMISSION`);
      } else {
        console.log(`  ⚠️  ${modelName} — ERROR: ${msg.slice(0, 80)}`);
      }
    }
  }

  console.log('\n✅ Done!');
}

main();
