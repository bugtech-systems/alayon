import { Router } from 'express';
import { upsertTraining } from '../ai/train.js';

const router = Router();

router.post('/train', async (req, res) => {
  try {
    const result = await upsertTraining(req.body || {});
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

export default router;