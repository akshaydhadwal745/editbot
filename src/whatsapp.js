// Minimal WhatsApp Cloud API client (pattern from instagram-manager's
// whatsappSender/whatsappMediaService, rewritten fresh for this bot).
const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { cfg, ssmGet } = require('./config');

const base = () => `https://graph.facebook.com/${cfg.graphVersion}`;
const auth = () => ({ Authorization: `Bearer ${ssmGet(cfg.ssm.waToken)}` });

async function send(to, payload) {
  try {
    const body = { messaging_product: 'whatsapp', ...payload };
    if (to) body.to = to;
    const res = await axios.post(`${base()}/${cfg.phoneNumberId}/messages`, body,
      { headers: { ...auth(), 'Content-Type': 'application/json' }, timeout: 20000 });
    return res.data;
  } catch (err) {
    console.error('[wa] send failed:', JSON.stringify(err.response?.data || err.message));
    throw err;
  }
}

const sendText = (to, body) => send(to, { type: 'text', text: { body: body.slice(0, 4000), preview_url: false } });

async function markRead(messageId) {
  return send(undefined, { status: 'read', message_id: messageId }).catch(() => {});
}

// Download an inbound media item to a local path. Returns { path, mime }.
async function downloadMedia(mediaId, destNoExt) {
  const meta = await axios.get(`${base()}/${mediaId}`, { headers: auth(), timeout: 20000 });
  const { url, mime_type: mime } = meta.data;
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime] || 'bin';
  const file = await axios.get(url, { headers: auth(), responseType: 'arraybuffer', timeout: 60000 });
  const path = `${destNoExt}.${ext}`;
  fs.writeFileSync(path, Buffer.from(file.data));
  return { path, mime };
}

async function uploadMedia(path, mime) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', fs.createReadStream(path), { contentType: mime });
  const res = await axios.post(`${base()}/${cfg.phoneNumberId}/media`, form,
    { headers: { ...auth(), ...form.getHeaders() }, timeout: 120000, maxBodyLength: Infinity });
  return res.data.id;
}

async function sendImage(to, path, caption) {
  const id = await uploadMedia(path, 'image/jpeg');
  return send(to, { type: 'image', image: { id, caption: (caption || '').slice(0, 1000) } });
}

async function sendDocument(to, path, filename, caption, mime = 'image/jpeg') {
  const id = await uploadMedia(path, mime);
  return send(to, { type: 'document', document: { id, filename, caption: (caption || '').slice(0, 1000) } });
}

// Approved template (works outside the 24-hour customer-service window).
const sendTemplate = (to, name = 'hello_world', lang = 'en_US') =>
  send(to, { type: 'template', template: { name, language: { code: lang } } });

module.exports = { sendText, sendImage, sendDocument, sendTemplate, downloadMedia, markRead };
