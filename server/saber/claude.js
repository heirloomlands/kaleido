// Claude as the editor's second pair of eyes. Given a frame from the video at every detected cue, plus the cue
// sheet, it decides which cues are real blaster shots, where each bolt should come from and land (aimed at the
// blade or the body), what colour it is, and whether the saber deflects it. Answers come back as strict JSON.
import { loadConfig } from '../config.js';

const SYSTEM = `You are the visual-effects supervisor for Saber Cut, a tool that adds Star Wars blaster fire to home-made
lightsaber videos. You receive a cue sheet (moments where a blaster-like sound or flash was detected) and one still
frame per cue, taken from the video at that moment. Frame coordinates are normalised: x from 0 (left) to 1 (right),
y from 0 (top) to 1 (bottom).

For every cue decide:
- keep: is this a real shot that should get a bolt? Drop cues that are clearly noise (speech, music hits, footsteps)
  when the frame shows no shooter, no saber block and no flash. When unsure, keep it with lower confidence.
- from / to: where the bolt starts and lands. Bolts come from off-frame or from a blaster held by a person; they fly
  in a straight line. If a lightsaber is visible and the performer is clearly blocking (blade raised, facing the
  threat), aim "to" at the blade and set kind "deflect" with "via" pointing away from the blade towards an edge of the
  frame. If the bolt should hit a wall or the floor, kind "hit". Otherwise kind "shot" (it flies through the frame).
- look: red for Imperial/stormtrooper fire, green for rebel blasters, blue for clone-era, yellow/purple/white when the
  scene calls for it. Keep one consistent colour for one shooter.
- dur: flight time in seconds (0.18 for a short fast bolt across a close frame, up to 0.45 for a long crossing).
- note: one short sentence for the editor.
- body: a point in the middle of the performer's torso in that frame (used to cut them out so bolts can pass behind them).
- A cue marked "blade": true was found from the blade's own motion, and its frame is the moment of impact. "trigger" says what the blade
  did: "ignite" (the saber just lit up: the classic ignite-and-deflect, keep it), "flash" (the blade flashed, as a saber does when
  it blocks a bolt: keep it), "stop" (a swing that stops dead), "snap" (a
  swing that snaps back) or "swing" (the blade at full speed, the bolt batted on). Its "to" is already on the blade where the bolt
  meets it and its "from" is a shooter off the side of the picture, so keep it a deflect and keep both unless the frame clearly shows
  no lit saber there. A dark frame with a freshly lit blade is a real shot, not a setup frame.
Return the cues in the same order with the same ids. Be decisive and concrete.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string', description: 'Two sentences on the scene and the overall plan.' },
    cues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer' },
          keep: { type: 'boolean' },
          confidence: { type: 'number', description: '0..1' },
          kind: { type: 'string', enum: ['shot', 'deflect', 'hit'] },
          look: { type: 'string', enum: ['red', 'green', 'blue', 'yellow', 'purple', 'white'] },
          // The structured-output schema only allows minItems 0 or 1, so "exactly two numbers" is said in words.
          from: { type: 'array', items: { type: 'number' }, description: 'Exactly two numbers [x, y], normalised 0..1.' },
          to: { type: 'array', items: { type: 'number' }, description: 'Exactly two numbers [x, y], normalised 0..1.' },
          via: { type: 'array', items: { type: 'number' }, description: 'Exactly two numbers [x, y], normalised 0..1 (repeat "to" when not a deflect).' },
          dur: { type: 'number' },
          note: { type: 'string' },
          body: { type: 'array', items: { type: 'number' }, description: 'Exactly two numbers [x, y]: a point in the middle of the performer’s torso in this frame (not on a blade, arm or hair); [0, 0] when no one is in frame.' },
        },
        required: ['id', 'keep', 'confidence', 'kind', 'look', 'from', 'to', 'via', 'dur', 'note', 'body'],
      },
    },
  },
  required: ['summary', 'cues'],
};

async function client() {
  const cfg = loadConfig();
  const key = cfg.claude.apiKey || process.env.ANTHROPIC_API_KEY || '';
  let mod;
  try { mod = await import('@anthropic-ai/sdk'); }
  catch { throw new Error('The Anthropic SDK is not installed: run `npm install` in the Kaleido folder'); }
  const Anthropic = mod.default;
  // With no key in the config, the SDK resolves ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / an `ant auth login` profile itself.
  return { Anthropic, client: key ? new Anthropic({ apiKey: key }) : new Anthropic(), model: cfg.claude.model || 'claude-opus-5-5' };
}

function textOf(msg) { return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''); }

/**
 * Plan the cues. frames: [{ id, jpeg (base64, no prefix) }], cues: the sheet, comp: { width, height, duration }.
 * Returns { summary, cues: [...], usage, model }.
 */
export async function planCues({ frames, cues, comp, notes, cadence }) {
  const { Anthropic, client: c, model } = await client();
  const content = [];
  // cadence: a one-paragraph summary of timings measured from a reference clip the editor chose (see the Cadence card)
  const ref = cadence ? `\nReference cadence the editor wants this edit to feel like (measured from a reference clip; prefer these flight times and keep the rhythm, but the frames still decide what is a real shot): ${cadence}` : '';
  content.push({ type: 'text', text: `Video: ${comp.width}x${comp.height}, ${comp.duration.toFixed(1)} s. ${notes ? 'Editor notes: ' + notes : ''}${ref}\nCue sheet (times in seconds; "from"/"to" are the editor's current guesses):\n${JSON.stringify(cues.map((q) => ({ id: q.id, t: Math.round(q.t * 100) / 100, dur: q.dur, score: q.score, kind: q.kind, look: q.look, from: q.from, to: q.to, ...(q.blade ? { blade: true, trigger: q.trigger || 'stop' } : {}) })), null, 0)}` });
  for (const f of frames) {
    content.push({ type: 'text', text: `Frame for cue ${f.id} at ${Number(f.t).toFixed(2)} s:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg } });
  }
  content.push({ type: 'text', text: 'Return the plan as JSON.' });
  try {
    const stream = c.beta.messages.stream({
      model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content }],
    });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error(`Claude declined: ${msg.stop_details?.explanation || msg.stop_details?.category || 'no reason given'}`);
    if (msg.stop_reason === 'max_tokens') throw new Error('Claude ran out of room; try fewer cues at once');
    let plan;
    try { plan = JSON.parse(textOf(msg)); } catch { throw new Error('Claude answered, but not with valid JSON'); }
    return { ...plan, usage: msg.usage, model: msg.model };
  } catch (e) {
    throw apiError(Anthropic, e);
  }
}

/** A plain question about the edit, with the cue sheet and up to a few frames as context. */
export async function ask({ question, frames = [], cues, comp }) {
  const { Anthropic, client: c, model } = await client();
  const content = [{ type: 'text', text: `Context: a ${comp.width}x${comp.height} video, ${comp.duration.toFixed(1)} s, with this cue sheet:\n${JSON.stringify(cues)}` }];
  for (const f of frames.slice(0, 6)) { content.push({ type: 'text', text: `Frame at ${Number(f.t).toFixed(2)} s:` }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg } }); }
  content.push({ type: 'text', text: question });
  try {
    const stream = c.beta.messages.stream({
      model, max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM + '\nWhen asked a question rather than for a plan, answer in plain prose, briefly, as a VFX supervisor talking to an editor.', cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content }],
    });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error(`Claude declined: ${msg.stop_details?.explanation || 'no reason given'}`);
    return { answer: textOf(msg), usage: msg.usage, model: msg.model };
  } catch (e) {
    throw apiError(Anthropic, e);
  }
}

function apiError(Anthropic, e) {
  if (e instanceof Anthropic.AuthenticationError) return new Error('Claude rejected the API key. Set a valid key on the Saber Cut page (Settings) or run `ant auth login`.');
  if (e instanceof Anthropic.RateLimitError) return new Error('Claude is rate-limited right now; try again in a moment.');
  if (e instanceof Anthropic.BadRequestError) return new Error(`Claude refused the request: ${e.message}`);
  if (e instanceof Anthropic.APIConnectionError) return new Error('Could not reach the Claude API (offline?).');
  if (e instanceof Anthropic.APIError) return new Error(`Claude API error ${e.status}: ${e.message}`);
  if (/resolve authentication method/i.test(e.message || '')) return new Error('No Claude credentials yet: put an Anthropic API key on the Saber Cut Connect tab, set ANTHROPIC_API_KEY, or run `ant auth login`.');
  return e;
}
