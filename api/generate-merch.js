import { checkAndCount, refundUse } from './_usage.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const input = req.body || {};
  if (typeof input.imageData !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/.test(input.imageData)) {
    return res.status(400).json({ error: 'A valid image is required' });
  }

  // ===== GATE: verify user + check/count monthly limit =====
  const gate = await checkAndCount(req, 'merch');
  if (!gate.ok) {
    return res.status(gate.status).json({ error: gate.error, plan: gate.plan || null });
  }
  // ==========================================================

  try {
    const { prompt, imageData, productType, color } = req.body;
    if (!imageData) {
      return res.status(400).json({ error: 'Image is required' });
    }
    const mm = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(imageData);
    const mime = mm ? mm[1] : 'image/png';
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
    const base64Data = imageData.replace(/^data:image\/[\w+.-]+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');
    const formData = new FormData();
    const blob = new Blob([buffer], { type: mime });
    formData.append('image', blob, 'design.' + ext);
    formData.append('prompt', `Professional product mockup photography. Place this exact artwork design on a ${color} ${productType}. ${prompt ? 'Artist direction: ' + prompt + '.' : ''} Studio lighting, high quality commercial photography, the design clearly visible on the product, realistic fabric texture, professional merch mockup.`);
    // gpt-image-1 was shut down by OpenAI on Oct 23, 2026. Override with OPENAI_IMAGE_MODEL in Vercel if needed.
    formData.append('model', process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.5-sunburst');
    formData.append('n', '1');
    formData.append('size', '1024x1024');
    const fetchResponse = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: formData,
    });
    const result = await fetchResponse.json().catch(() => ({ error: { message: 'OpenAI returned status ' + fetchResponse.status } }));
    if (result.data && result.data[0]) {
      const img = result.data[0];
      return res.status(200).json({
        data: [{ url: img.b64_json ? `data:image/png;base64,${img.b64_json}` : img.url }]
      });
    } else {
      throw new Error(result.error?.message || 'No image returned');
    }
  } catch (error) {
    await refundUse(gate.userId, 'merch', gate.credit, gate.reservationId);
    console.error('Generate merch error:', error);
    return res.status(500).json({
      error: 'Failed to generate mockup',
      details: String(error.message || '').replace(/sk-[A-Za-z0-9_-]{8,}/g, '[key hidden]').slice(0, 300)
    });
  }
}

