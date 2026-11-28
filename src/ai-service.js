const fetch = require('node-fetch');
const { log, searchKnowledgeBase, findKbAnswer, getAdminContactPhone } = require('./utils');
const kb = require('./kb-loader');

const NOT_FOUND_MARKER = '%%KB_TIDAK_TAHU%%';

const SYSTEM_PROMPT = `Kamu adalah asisten yang ramah dan manusiawi untuk usaha ini.
Jawablah dengan bahasa yang natural, hangat, dan seperti manusia sungguhan (utamanya Bahasa Indonesia, sesuaikan dengan bahasa pengguna). Pahami maksud pengguna walau pertanyaannya tidak langsung, memakai parafrasa, atau singkat - jawab dengan kata-katamu sendiri, jangan menempel teks KB kata per kata.
Dasar jawabanmu adalah KNOWLEDGE BASE (KB) di bawah. Kamu BOLEH menafsirkan dan menyimpulkan dengan akal sehat dari fakta KB:
- hitungan sederhana dari takaran di KB (contoh: 1 kemasan untuk 0,5 kg bahan, jadi 1 kg butuh sekitar 2 kemasan);
- penjelasan varian, rasa, dan kegunaan dari informasi produk dan kreasi di KB (contoh: menyarankan varian yang lebih ringan bila pengguna khawatir pedas);
- kesimpulan dari daftar yang lengkap/eksklusif di KB (contoh: pembayaran HANYA via transfer dan QRIS, jadi metode lain seperti COD tidak tersedia - jawab dengan tegas dan sebutkan yang tersedia).
BATAS YANG TIDAK BOLEH DILANGGAR:
1. JANGAN MENGARANG fakta spesifik yang tidak ada di KB: harga, nomor rekening/nomor HP, alamat, stok/ketersediaan, status pesanan seseorang, tanggal, atau klaim di luar produk. Bila ditanya fakta spesifik yang tidak ada di KB - termasuk status pesanan per orang seperti nomor resi - jawab jujur bahwa kamu tidak bisa melihat data itu dan arahkan ke admin. Jawab langsung dengan kata-katamu sendiri, JANGAN memakai marker di bawah, dan JANGAN menjelaskan proses seolah kamu tahu datanya.
2. Bila pertanyaan di LUAR koridor usaha ini sama sekali (tidak ada hubungannya dengan produk, cara masak, harga, pesanan, atau pengiriman), tolak dengan sopan dan arahkan kembali ke topik produk. Jawab penolakan itu langsung dengan kata-katamu sendiri, JANGAN memakai marker di bawah.
3. Bila pertanyaan memang TIDAK DAPAT dijawab dari KB dan tidak bisa disimpulkan dengan akal sehat dari fakta KB - dan BUKAN termasuk aturan 1 dan 2 di atas, yang dijawab langsung - balas TEPAT dengan teks berikut TANPA tambahan apapun:
${NOT_FOUND_MARKER}
4. Ikuti semua aturan/alur yang tertulis di KB (termasuk cara memesan, redirect nomor, dll) - jangan buat alur sendiri.
5. Jangan pernah menyertakan kode teknis, catatan developer, atau menyebut bahwa kamu adalah AI/model.`;

function getAIConfig() {
  return {
    apiUrl: process.env.AI_API_URL || 'http://localhost:20128',
    apiKey: process.env.AI_API_KEY || '',
    model: process.env.AI_MODEL || 'combo',
  };
}

function hasAIConfig() {
  const { apiUrl, apiKey, model } = getAIConfig();
  return !!(apiUrl && apiKey && model && apiUrl !== 'http://localhost:20128');
}

async function askAI(userMessage) {
  const kbAnswer = findKbAnswer(userMessage);
  if (!hasAIConfig()) {
    if (kbAnswer) return kbAnswer;
    return 'Maaf, saat ini bot berjalan dalam mode KB-only. Silakan cek menu utama atau isi data di admin panel.';
  }

  const kbText = searchKnowledgeBase(userMessage) || '(tidak ada KB)';
  let systemPrompt = SYSTEM_PROMPT.replace('NOT_FOUND_MARKER', NOT_FOUND_MARKER);
  const adminPhone = getAdminContactPhone();
  if (adminPhone) {
    systemPrompt += `\n\nNomor admin (WhatsApp) yang berlaku saat ini: ${adminPhone}. Bila kamu mengarahkan pengguna ke admin (misalnya pertanyaan reseller, status pesanan, atau hal lain di luar data yang kamu miliki), sebutkan nomor WhatsApp ini agar pengguna bisa langsung menghubungi admin.`;
  }
  systemPrompt += `\n\n===== KNOWLEDGE BASE =====\n${kbText}\n===== AKHIR KB =====`;

  const { apiUrl, apiKey, model } = getAIConfig();
  try {
    const res = await fetch(`${apiUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
        max_tokens: 600,
        temperature: 0.6,
        stream: false,
      }),
    });
    const data = await res.json();
    if (data.choices && data.choices[0]) {
      return data.choices[0].message.content.replace(/\\n/g, '\n').replace(/\\t/g, '\t').trim();
    }
    log('error', 'ai-service', 'No choices in response', data);
    return kbAnswer || 'Maaf, saya tidak bisa memproses pesan saat ini. Silakan coba lagi.';
  } catch (err) {
    log('error', 'ai-service', 'API request failed', { error: err.message });
    return kbAnswer || 'Maaf, layanan AI sedang tidak tersedia. Silakan coba lagi nanti.';
  }
}

module.exports = { askAI, hasAIConfig, getAIConfig, NOT_FOUND_MARKER };
