// Deck School: how the Decks teach themselves.
//   TOUR      a spotlight walk round every control, with what it does and when a DJ reaches for it
//   LESSONS   fourteen in order, each done only when the gear is really in the state asked for (nothing taken on trust)
//   CHALLENGES, QUESTIONS, TIPS  shuffled endlessly after the lessons
//   GLOSSARY  the words
// It reads the decks through snap() (see pages/decks.js) a few times a second and lights up the control it means.
import { h, clear } from './ui.js';

const U = (k) => (k ? k.toUpperCase() : '');
const loadedDeck = (s) => (s.a.loaded ? 'a' : s.b.loaded ? 'b' : null);
const playingDeck = (s) => (s.a.playing ? 'a' : s.b.playing ? 'b' : null);
const n = (s, k) => s.seen[k] || 0;
const more = (s, s0, k) => n(s, k) > n(s0, k);

export const TOUR = [
  { sel: '#dj-scroll', title: 'The scrolling display', text: 'Both tracks run right to left past the white line, which is "now". Thin marks are beats, tall ones are bars, the green ones with a number are 16-beat phrases. When the marks of the two tracks line up, the beats do.' },
  { sel: '#deckA .dk-wave', title: 'The overview', text: 'The whole track at a glance. Thick, bright stretches are full of drums; thin ones are breakdowns and intros, the places to mix in and out. Click anywhere to jump.' },
  { sel: '#deckA .dk-bpm', title: 'BPM', text: 'The tempo, read from the file. If it looks wrong, click along with the beat to set it (shift-click halves it, alt-click doubles it). Everything rhythmic, loops, echo, beat jumps, follows this number.' },
  { sel: '#deckA .dk-key', title: 'Key', text: 'The musical key as a Camelot code (8A, 9A, 8B…). Tracks with the same number, one number apart, or the same number with the other letter blend sweetly. The library marks them for you.' },
  { sel: '#deckA .dk-jog', title: 'Jog wheel', text: 'Stopped: drag to wind through the track and find the exact first beat. Playing: drag to nudge the beat a hair faster or slower, the way you pull two records back together.' },
  { sel: '#deckA .dk-pitch', title: 'Pitch fader', text: 'Sets the speed. Down is faster, like the real thing. The ±8% button widens the reach to 16% or 50% for big tempo jumps. Key keeps the notes in tune while the speed changes.' },
  { sel: '#deckA .dk-pads', title: 'Hot cues', text: 'Eight bookmarks. Empty pad: marks this spot (snapped to the beat). Lit pad: jumps there, instantly and in time. Right-click clears. Put them on the first beat, the drop, the breakdown, and the track is yours to re-arrange.' },
  { sel: '#deckA .dk-loop', title: 'Loops', text: 'The big button loops that many beats from the nearest beat; ½ and ×2 shrink or grow it. In / Out set a loop by hand. Roll is a one-beat stutter you hold, that lets go where the track would have been. Slip keeps your place in the track through loops and jumps.' },
  { sel: '#deckA .dk-jump', title: 'Beat jump', text: 'Skip forwards or back by exactly one or four beats, staying in time. The quickest way to shorten an intro or line up a phrase.' },
  { sel: '#deckA .dk-fx', title: 'FX', text: 'One effect from the Rack: Echo, Reverb, Flanger, Wobble, Gate, Crush or Chorus, each in time with the track. Amount is how much. The classic move: echo on the last beat before you cut a track out.' },
  { sel: '#deckA .dk-transport', title: 'CUE · PLAY · SYNC', text: 'CUE while playing: back to the cue point and stop. CUE while stopped somewhere else: that becomes the cue point. Held on the cue point: plays for as long as you hold, to check a start. SYNC matches tempo and beat to the other deck. The − and + nudge the speed while held.' },
  { sel: '#stripA', title: 'The channel strip', text: 'Top to bottom: Gain (how loud the track comes in), High, Mid and Low (all the way down removes that band entirely), and Filter (left closes the highs off, right removes the bass). The fader at the bottom is this deck\'s volume, with a meter beside it.' },
  { sel: '#mixer .xfade', title: 'Crossfader', text: 'Left is only A, right is only B, the middle is both. Below it, the curve: smooth for long blends, sharp for quick swaps, cut for scratching.' },
  { sel: '#mixer .mx-top', title: 'Master', text: 'The volume of the whole mix, and its meter. A limiter sits after it so nothing clips, but keep the meter out of the red: louder comes from the sound system, not from here.' },
  { sel: '#dj-rec', title: 'Record', text: 'Records the master to a WAV file in your downloads. Record your practice, listen back tomorrow: you will hear things you cannot hear while mixing.' },
  { sel: '#dj-trip', title: 'Trip', text: 'A kaleidoscope drawn from the sound of the mix. It does nothing useful. Press T to toggle it.' },
  { sel: '#dj-school', title: 'School', text: 'Lessons, then endless challenges, questions and tips. Each lesson is only marked done when the gear is really in the state it asked for. Shift+S opens it.' },
];

const FULL = 'Load a track on a deck first (press A or B next to a track in the library).';
export const LESSONS = [
  { say: 'Load a track on Deck A: in the library below, press "A" next to any track.', why: 'The deck reads the file for its waveform, tempo, key and loudness, then trims its gain so every track lands at about the same level.', hi: '#dj-list', ok: (s) => s.a.loaded },
  { say: 'Now load a track on Deck B. Try one marked "key" in the library: it will blend sweetly with A.', why: 'Two decks, so one plays to the room while you get the next ready. Keys a step apart on the Camelot wheel sound right together.', hi: '#dj-list', ok: (s) => s.b.loaded },
  { say: 'Slide the crossfader all the way to the A side.', why: 'The crossfader decides which deck the room hears. Fully left is only A, fully right is only B.', hi: '#mixer .xfade', ok: (s) => s.x <= 0.03 },
  { say: 'Press PLAY on Deck A.', why: 'Watch the top display: the track scrolls past the white line. Tall marks are bars; the green numbered ones are phrases of 16 beats.', hi: '#deckA [data-a=play]', ok: (s) => s.a.playing },
  { say: 'While it plays, press hot cue pad 1 on Deck A right on a strong beat.', why: 'A hot cue is a bookmark, snapped to the nearest beat. DJs put them on the first beat, the drop and the breakdown.', hi: '#deckA .dk-pads', ok: (s) => s.a.hots >= 1 },
  { say: 'Press that lit pad again to jump straight back to it.', why: 'Jumping to a hot cue is instant and stays in time, because it was snapped to the grid.', hi: '#deckA .dk-pads', ok: (s, s0) => more(s, s0, 'hotjump:a') },
  { say: (s) => `In the mixer, turn Deck ${U(loadedDeck(s) || 'a')}'s LOW knob all the way down, listen, then bring it back to the middle.`, why: 'LOW is the bass and kick drum. Two basslines at once sound muddy, so DJs cut one while blending.', hi: (s) => `#strip${U(loadedDeck(s) || 'a')} [data-k=low]`,
    ok: (s, s0, m) => { const k = loadedDeck(s); if (!k) return false; if (s[k].low <= -0.9) m.down = true; return !!m.down && Math.abs(s[k].low) < 0.05; } },
  { say: 'On a playing deck, press the big loop button (it says 4). Let it go round, then press it again to leave.', why: 'A loop holds a section in place, snapped to the beat. It buys time and stretches an intro or outro for a longer blend.', hi: '[data-a=loop]', ok: (s, s0, m) => { if (s.a.loop || s.b.loop) m.on = true; return !!m.on && !s.a.loop && !s.b.loop; } },
  { say: 'Get both decks playing, then press SYNC on Deck B.', why: 'SYNC matches the tempo to the other deck and lines the beats up. Watch the beat marks on top fall into step.', hi: '#deckB [data-a=sync]', ok: (s, s0) => more(s, s0, 'sync:b') && s.a.loaded && s.b.loaded },
  { say: 'Your first blend: with the crossfader on the side that is playing, slide it slowly all the way to the other side.', why: 'That is a mix. Everything else is about making this moment sound good.', hi: '#mixer .xfade', ok: (s, s0, m) => { if (m.from == null && (s.x < 0.1 || s.x > 0.9)) m.from = s.x < 0.5 ? 0 : 1; return m.from != null && Math.abs(s.x - m.from) > 0.95; } },
  { say: (s) => `On Deck ${U(playingDeck(s) || loadedDeck(s) || 'a')}, press the FX "On" button with Echo chosen, turn Amount up, listen, then switch it off.`, why: 'Effects are spice. Echo on the last beat before a change is the classic move.', hi: (s) => `#deck${U(playingDeck(s) || loadedDeck(s) || 'a')} .dk-fx`,
    ok: (s, s0, m) => { const k = playingDeck(s) || loadedDeck(s); if (!k) return false; if (s[k].fx) m.on = true; return !!m.on && !s[k].fx; } },
  { say: 'While a deck is playing, press its CUE button.', why: 'CUE snaps back to the cue point and stops. Stopped on the cue point, holding CUE plays for as long as you hold: that is how DJs check a start.', hi: '[data-a=cue]', ok: (s, s0) => more(s, s0, 'cue') },
  { say: 'Press +4 on a playing deck to beat-jump four beats ahead, in time.', why: 'Beat jumps move by whole beats so the groove never stumbles. Use them to shorten an intro or land on a phrase.', hi: '.dk-jump', ok: (s, s0) => more(s, s0, 'jump') },
  { say: 'Hold Roll on a playing deck for a second, then let go.', why: 'A loop roll is a stutter that lets go exactly where the track would have been. Build tension without losing the place.', hi: '.dk-roll', ok: (s, s0) => more(s, s0, 'roll') },
];
export const TASKS = [
  { say: 'Bass swap: with both decks playing, cut LOW all the way on one deck while the other stays in the middle.', why: 'Only one bassline at a time. Swapping the lows is the heart of most blends.', need: (s) => s.a.loaded && s.b.loaded, hi: '.mixer [data-k=low]', ok: (s) => (s.a.low <= -0.9 && Math.abs(s.b.low) < 0.1) || (s.b.low <= -0.9 && Math.abs(s.a.low) < 0.1) },
  { say: 'Start a loop, then press ½ twice to shrink it to a quarter of its size.', why: 'Halving a loop again and again builds tension before a drop: a loop roll by hand.', need: loadedDeck, hi: '[data-a=half]', ok: (s, s0, m) => { for (const k of ['a', 'b']) if (s[k].loop && m[k] == null) m[k] = s[k].loopSize; return ['a', 'b'].some((k) => s[k].loop && m[k] != null && s[k].loopSize <= m[k] / 4); } },
  { say: 'Start a loop and double it twice with ×2.', why: 'Doubling lets a short loop grow back into the full phrase without a jump.', need: loadedDeck, hi: '[data-a=double]', ok: (s, s0, m) => { for (const k of ['a', 'b']) if (s[k].loop && m[k] == null) m[k] = s[k].loopSize; return ['a', 'b'].some((k) => s[k].loop && m[k] != null && s[k].loopSize >= m[k] * 4); } },
  { say: (s) => `Filter sweep: turn Deck ${U(loadedDeck(s))}'s FILTER all the way left, then slowly back to the middle.`, why: 'Left closes the highs off, like hearing the track through a wall. Opening it back up feels like the track arriving.', need: loadedDeck, hi: (s) => `#strip${U(loadedDeck(s))} [data-k=filter]`, ok: (s, s0, m) => { const k = loadedDeck(s); if (!k) return false; if (s[k].filter <= -0.85) m.d = true; return !!m.d && s[k].filter === 0; } },
  { say: (s) => `Now the other way: Deck ${U(loadedDeck(s))}'s FILTER all the way right, then back to the middle.`, why: 'Right removes the bass, leaving the track thin and airy. Good for sliding a track out of a mix.', need: loadedDeck, hi: (s) => `#strip${U(loadedDeck(s))} [data-k=filter]`, ok: (s, s0, m) => { const k = loadedDeck(s); if (!k) return false; if (s[k].filter >= 0.85) m.d = true; return !!m.d && s[k].filter === 0; } },
  { say: 'Fill four hot cue pads on one deck: the first beat, the build, the drop and the breakdown.', why: 'With four cues set you can re-arrange a track live.', need: loadedDeck, hi: '.dk-pads', ok: (s) => s.a.hots >= 4 || s.b.hots >= 4 },
  { say: 'Clear a hot cue: right-click a lit pad.', why: 'Cues in the wrong place are worse than none. Clear and re-set them until they land on the beat.', need: (s) => s.a.hots || s.b.hots, hi: '.dk-pads', ok: (s, s0) => more(s, s0, 'hotclear') },
  { say: (s) => `Nudge: while Deck ${U(playingDeck(s))} plays, hold its + or − button for a moment (or drag its jog wheel).`, why: 'When two beats drift apart, a nudge speeds one deck up or slows it down for a moment to pull them back together. This is beatmatching by ear.', need: playingDeck, hi: (s) => `#deck${U(playingDeck(s))} .dk-bend`, ok: (s, s0) => more(s, s0, 'bend') },
  { say: (s) => `Move Deck ${U(loadedDeck(s))}'s pitch fader until its speed reads +4% or more. Remember: down is faster.`, why: 'The pitch fader sets the tempo. Before SYNC existed, this fader and your ears were the whole job.', need: loadedDeck, hi: (s) => `#deck${U(loadedDeck(s))} .dk-pitch`, ok: (s) => { const k = loadedDeck(s); return !!k && s[k].pitch >= 0.04; } },
  { say: (s) => `Switch Key off for Deck ${U(loadedDeck(s))}, move its pitch fader and listen to the notes change; then switch Key back on.`, why: 'Without key lock a faster track also sounds higher, like a record. With it, vocals stay natural.', need: loadedDeck, hi: (s) => `#deck${U(loadedDeck(s))} [data-a=keylock]`, ok: (s, s0, m) => { const k = loadedDeck(s); if (!k) return false; if (!s[k].keylock && more(s, s0, 'pitch:' + k)) m.off = true; return !!m.off && s[k].keylock; } },
  { say: (s) => `Press the range button above Deck ${U(loadedDeck(s))}'s pitch fader until it reads ±16%.`, why: '8% is precise and covers most mixes. 16% and 50% are for big tempo jumps between styles.', need: (s) => { const k = loadedDeck(s); return k && s[k].range !== 0.16; }, hi: (s) => `#deck${U(loadedDeck(s))} [data-a=range]`, ok: (s) => { const k = loadedDeck(s); return !!k && s[k].range === 0.16; } },
  { say: 'Stop a deck, then drag its jog wheel round to wind through the track.', why: 'This is how you find the exact first beat to set a cue on. One full turn is just under two seconds.', need: loadedDeck, hi: '.dk-jog', ok: (s, s0) => more(s, s0, 'scrub') },
  { say: 'Tap tempo: click a deck\'s BPM box four times along with the beat.', why: 'When the tempo reads wrong, tapping it in resets the beat marks, loop lengths and echo timing.', need: playingDeck, hi: '.dk-bpm', ok: (s, s0) => n(s, 'tap') >= n(s0, 'tap') + 4 },
  { say: 'Crossfader cuts: flick the crossfader fully to one side, to the other, and back again.', why: 'Fast cuts between two tracks are the basis of scratch and hip hop mixing. Set the curve to "cut" first.', need: (s) => s.a.loaded && s.b.loaded, hi: '#mixer .xfade', ok: (s, s0, m) => { m.p = m.p || ''; const e = s.x < 0.05 ? 'L' : s.x > 0.95 ? 'R' : ''; if (e && m.p.slice(-1) !== e) m.p += e; return m.p.length >= 3; } },
  { say: (s) => `Echo out: switch Echo on for Deck ${U(playingDeck(s))} while it plays, then press PAUSE and hear the tail ring on.`, why: 'The echo carries on after the track stops, which hides the cut. An easy, clean way out of a track.', need: playingDeck, hi: (s) => `#deck${U(playingDeck(s))} .dk-fx`, ok: (s, s0, m) => { const k = playingDeck(s) || loadedDeck(s); if (!k) return false; if (s[k].fx && s[k].fxType === 'echo' && s[k].playing) m.on = true; return !!m.on && s[k].fx && !s[k].playing; } },
  { say: (s) => `Pick Wobble in Deck ${U(loadedDeck(s))}'s FX menu and switch it on. It pulses once per beat.`, why: 'A filter that opens and closes in time with the track. Amount sets how deep it bites.', need: loadedDeck, hi: (s) => `#deck${U(loadedDeck(s))} .dk-fx`, ok: (s) => { const k = loadedDeck(s); return !!k && s[k].fx && s[k].fxType === 'autofilter'; } },
  { say: (s) => `Pick Gate in Deck ${U(loadedDeck(s))}'s FX menu and switch it on: a trance gate chopping on eighth notes.`, why: 'A rhythmic gate turns a pad or a long note into a pattern. Keep Amount high for a hard chop.', need: loadedDeck, hi: (s) => `#deck${U(loadedDeck(s))} .dk-fx`, ok: (s) => { const k = loadedDeck(s); return !!k && s[k].fx && s[k].fxType === 'autopan'; } },
  { say: 'Switch Slip on, loop a playing deck for a bar or two, then leave the loop: it lands where the track would have been.', why: 'Slip mode means loops, rolls and jumps never lose your place. The underlying track keeps going underneath.', need: playingDeck, hi: '[data-a=slip]', ok: (s, s0, m) => { const k = playingDeck(s) || loadedDeck(s); if (!k) return false; if (s[k].slip && s[k].loop) m.on = true; return !!m.on && s[k].slip && !s[k].loop; } },
  { say: 'Press Trip.', why: 'A kaleidoscope drawn from the sound of your mix. It does nothing useful. Press it again when you have had enough.', need: (s) => !s.trip, hi: '#dj-trip', ok: (s) => s.trip },
  { say: 'Fade a deck out with its channel fader: bring it slowly all the way down, then back up.', why: 'Channel faders set how loud each deck is before the crossfader. Many DJs mix with these alone and leave the crossfader in the middle.', need: loadedDeck, hi: '.st-fader', ok: (s, s0, m) => { for (const k of ['a', 'b']) if (s[k].fader <= 0.02) m[k] = true; return ['a', 'b'].some((k) => m[k] && s[k].fader >= 0.7); } },
  { say: 'The long blend: both decks playing, crossfader in the exact middle, and one deck\'s LOW cut.', why: 'Both tracks ride together with one bassline. Hold it for a phrase, then swap the lows and fade the old track away.', need: (s) => s.a.loaded && s.b.loaded, hi: '.mixer', ok: (s) => s.a.playing && s.b.playing && Math.abs(s.x - 0.5) < 0.04 && (s.a.low <= -0.9 || s.b.low <= -0.9) },
  { say: 'Record a mix: press Rec, blend for at least a phrase, press Stop.', why: 'Listening back is the fastest way to get better. The file lands in your downloads.', need: (s) => s.a.loaded, hi: '#dj-rec', ok: (s, s0) => more(s, s0, 'record') },
];
export const QUIZ = [
  { q: 'Two tracks are blending and the bass sounds muddy. What do you reach for?', a: ['The LOW knob on one deck', 'The master volume', 'The pitch fader'], c: 0, why: 'Two basslines fight. Cut the low on one deck and the mix clears up at once.' },
  { q: 'You press CUE while the deck is playing. What happens?', a: ['It jumps to the cue point and stops', 'It sets a new cue point here', 'It starts a loop'], c: 0, why: 'Playing: back to the cue point and stop. Stopped somewhere else: that spot becomes the cue point.' },
  { q: 'One track is 140 BPM and the other is 70 BPM. Can they be mixed in time?', a: ['Yes: 70 is half of 140, so the beats line up', 'No, the gap is far too big', 'Only with key lock on'], c: 0, why: 'Half and double time share the same grid. Dubstep at 140 over hip hop at 70 is a classic pairing.' },
  { q: 'How many beats are in a bar of almost all dance music?', a: ['4', '3', '8'], c: 0, why: 'Four beats to a bar. The taller marks on the scrolling display are the first beat of each bar.' },
  { q: 'Music is built in phrases. How long is the usual phrase?', a: ['8 bars (32 beats)', '1 bar (4 beats)', '5 bars (20 beats)'], c: 0, why: 'Changes land every 8 or 16 bars. Start your blend on a phrase boundary and it sounds planned.' },
  { q: 'You push the pitch fader down (towards you). The track…', a: ['plays faster', 'plays slower', 'gets louder'], c: 0, why: 'On turntables and CDJs, towards you is faster. It feels backwards for about a day.' },
  { q: 'What does key lock do?', a: ['Changes the speed without changing the pitch of the notes', 'Stops the tempo from being changed', 'Locks the hot cues in place'], c: 0, why: 'Without it, faster also means higher, like a record. With it, the notes stay where they were.' },
  { q: 'The master meter is hitting the red. What should you do?', a: ['Turn the channel gain or master down', 'Turn the bass up to balance it', 'Nothing: red means it is loud enough'], c: 0, why: 'Red means the sound is being squashed. Louder comes from the sound system, not from the red.' },
  { q: 'Turning the FILTER knob to the left does what?', a: ['Removes the highs, leaving a muffled sound', 'Removes the bass', 'Adds echo'], c: 0, why: 'Left is a low-pass: only the low end gets through. Right is a high-pass: the bass falls away.' },
  { q: 'Track A is in 8A. Which of these keys blends most sweetly?', a: ['9A or 8B', '2B', '5A'], c: 0, why: 'On the Camelot wheel, one step round (7A, 9A) or the same number with the other letter (8B) are the safe moves.' },
  { q: 'What is a hot cue?', a: ['A bookmark in the track you can jump to instantly', 'A louder version of the cue button', 'A loop that plays backwards'], c: 0, why: 'Set them on the first beat, the drop, the breakdown. Then the track is yours to re-arrange.' },
  { q: 'The beats of two tracks are slowly drifting apart. What fixes it without anyone noticing?', a: ['A small nudge on the jog wheel or the +/− buttons', 'Stopping one track and starting again', 'Turning one track down'], c: 0, why: 'A nudge shifts one deck a hair. If they keep drifting, the tempos differ: correct the pitch fader too.' },
  { q: 'What is slip mode for?', a: ['Loops and jumps never lose your place in the track', 'Making the jog wheel heavier', 'Slowing the crossfader down'], c: 0, why: 'With slip on, the track keeps running underneath. Leave the loop and you are where you would have been.' },
  { q: 'Why would a DJ loop the last 4 beats of an outro?', a: ['To buy time and keep the beat going while the next track comes in', 'To make the track louder', 'To change its key'], c: 0, why: 'A loop turns a short outro into as much mixing time as you need.' },
  { q: 'Which knob sits at the very top of a mixer channel?', a: ['Gain (trim)', 'Low', 'Filter'], c: 0, why: 'Gain sets the level coming in, so a quiet track and a loud one can be matched. Then HIGH, MID and LOW follow, top to bottom.' },
  { q: 'Halving a loop over and over before a drop is called…', a: ['a loop roll', 'a backspin', 'a fade'], c: 0, why: '4 beats, 2, 1, a half, a quarter: the stutter builds tension, then you exit the loop on the drop.' },
  { q: 'On the scrolling display, what does the white line in the middle mark?', a: ['What is being heard right now', 'The end of the track', 'The cue point'], c: 0, why: 'Everything to its right is about to happen. DJs read ahead to see breakdowns and drops coming.' },
  { q: 'What does the green numbered mark on the scrolling display show?', a: ['The start of a 16-beat phrase', 'A hot cue', 'The loudest moment'], c: 0, why: 'Phrases are where changes land. Start blends on them and the mix sounds planned.' },
];
export const TIPS = [
  'Count along: "1, 2, 3, 4" on each beat. Start the new track on a "1" and half the work is done.',
  'Read the waveform. Thick, tall sections are full of drums and bass. Thin sections are breakdowns: good places to mix out.',
  'Record your practice and listen back the next day. You will hear things you cannot hear while mixing.',
  'SYNC is a tool, not a cheat. Use it, and also practise with it off: nudging by ear trains you to hear when beats drift.',
  'Leave headroom. Keep the meters in the green and yellow. A mix in the red sounds worse on every sound system.',
  'Double-click any knob to snap it back. Do it before loading the next track, or an old EQ cut will catch you out.',
  'Pick the next track before you need it. The best mixes are decided in the library, not on the faders.',
  'Tracks in the same or a neighbouring key blend sweetly. If two melodies clash, mix where one of them has only drums.',
  'Less is more with effects. One echo at the right moment is remembered. Constant effects are not.',
  'Loop the intro of the next track and you can blend for as long as you like, then let it run when the moment is right.',
  'Set hot cue 1 on the first downbeat of every track as you load it. Then every start is one press away.',
  'A gentle high cut on the incoming track hides it until you want it heard; open it up and the track arrives.',
];
export const GLOSSARY = [
  ['Beatmatching', 'Making two tracks run at the same tempo with their beats landing together.'],
  ['Phrase', 'A block of 8 or 16 bars. Changes in a track land on phrase boundaries, so mixes should too.'],
  ['Cue point', 'Where CUE returns to. Usually the first beat.'],
  ['Hot cue', 'A bookmark on a pad that jumps instantly and in time.'],
  ['Loop roll', 'A short loop you hold; when you let go the track is where it would have been.'],
  ['Slip', 'A mode where loops and jumps never lose your place in the track.'],
  ['Key lock', 'Changing the speed without changing the pitch of the notes.'],
  ['Camelot wheel', 'Keys written as 1A–12B so compatible keys are neighbours on a circle.'],
  ['Gain / trim', 'The level a track comes into the channel at, before EQ and the fader.'],
  ['Kill', 'Turning an EQ band all the way down so that band is gone entirely.'],
  ['Headroom', 'The space between your loudest moment and the red.'],
  ['Nudge', 'A brief speed change to pull drifting beats back together.'],
  ['Crossfader curve', 'How fast the crossfader moves the sound: smooth for blends, sharp for swaps, cut for scratching.'],
  ['Bass swap', 'Cutting the low band on one deck while bringing it up on the other, so only one bassline plays.'],
];

// ---------------------------------------------------------------------------------------------------- the runtime
const KEY = 'kaleido:school';
const T = { on: false, step: 0, score: 0, streak: 0, cur: null, s0: null, mem: null, done: false, bag: [], kind: '', timer: 0, auto: 0, tourAt: -1 };
let H = null;   // the hooks the page gives us: snap, el, decks, …

function keep() { try { localStorage.setItem(KEY, JSON.stringify({ on: T.on, step: T.step, score: T.score })); } catch { /* full */ } }
function light(sel) {
  document.querySelectorAll('.teachhi').forEach((e) => e.classList.remove('teachhi'));
  if (sel) document.querySelectorAll(sel).forEach((e) => e.classList.add('teachhi'));
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function nextItem() {
  T.done = false; T.mem = {}; T.s0 = H.snap();
  if (T.step < LESSONS.length) { T.cur = LESSONS[T.step]; T.kind = 'lesson'; return show(); }
  if (!T.bag.length) T.bag = shuffle(['task', 'quiz', 'task', 'tip', 'task', 'quiz']);
  let kind = T.bag.pop(); const s = T.s0;
  if (kind === 'task') {
    T.tasks = T.tasks && T.tasks.length ? T.tasks : shuffle(TASKS.slice());
    const i = T.tasks.findIndex((t) => (!t.need || t.need(s)) && !t.ok(s, s, {}));
    if (i < 0) { T.tasks = []; kind = 'quiz'; } else { T.cur = T.tasks.splice(i, 1)[0]; T.kind = 'task'; return show(); }
  }
  if (kind === 'quiz') { T.quiz = T.quiz && T.quiz.length ? T.quiz : shuffle(QUIZ.slice()); T.cur = T.quiz.pop(); T.kind = 'quiz'; return show(); }
  T.tips = T.tips && T.tips.length ? T.tips : shuffle(TIPS.slice()); T.cur = { tip: T.tips.pop() }; T.kind = 'tip'; show();
}
function head() {
  const label = T.kind === 'lesson' ? `Lesson ${T.step + 1} of ${LESSONS.length}` : T.kind === 'task' ? 'Challenge' : T.kind === 'quiz' ? 'Question' : T.kind === 'glossary' ? 'Glossary' : 'Tip';
  return h('div.thead', h('span', label), h('span.tscore', 'Score ', h('b', String(T.score)), T.streak > 1 ? ` · ${T.streak} in a row` : ''));
}
function show() {
  const c = T.cur, s = H.snap(), body = H.el.querySelector('.tbody');
  clear(body); body.append(head());
  if (T.kind === 'lesson' || T.kind === 'task') {
    body.append(h('p.tsay', typeof c.say === 'function' ? c.say(s) : c.say), h('p.twhy', c.why),
      h('div.tfoot', h('span.tfeed', 'Waiting for you…'), h('button.gbtn.sm', { dataset: { t: 'skip' } }, 'Skip')));
    light(typeof c.hi === 'function' ? c.hi(s) : c.hi);
  } else if (T.kind === 'quiz') {
    const order = shuffle(c.a.map((_, i) => i));
    body.append(h('p.tsay', c.q), h('div.topts', order.map((i) => h('button.gbtn.sm.opt', { dataset: { ans: i } }, c.a[i]))),
      h('div.tfoot', h('span.tfeed', ''), h('button.gbtn.sm', { dataset: { t: 'skip' } }, 'Skip')));
    light('');
  } else if (T.kind === 'glossary') {
    body.append(h('div.glossary', GLOSSARY.map(([w, d]) => h('div', h('b', w), ' · ', d))), h('div.tfoot', h('span.tfeed', ''), h('button.gbtn.sm.on', { dataset: { t: 'next' } }, 'Back to the lessons')));
    light('');
  } else {
    body.append(h('p.tsay', c.tip), h('div.tfoot', h('span.tfeed', ''), h('button.gbtn.sm.on', { dataset: { t: 'next' } }, 'Got it')));
    light('');
  }
}
function win(points) {
  const body = H.el.querySelector('.tbody');
  T.done = true; T.score += points; T.streak++; if (T.kind === 'lesson') T.step++; keep(); light('');
  const f = body.querySelector('.tfeed'); f.className = 'tfeed good'; f.textContent = ['Nice.', "That's it.", 'Clean.', 'Exactly.', "You've got it."][Math.floor(Math.random() * 5)] + ` +${points}`;
  body.classList.add('win'); setTimeout(() => body.classList.remove('win'), 900);
  const sk = body.querySelector('[data-t=skip]'); if (sk) { sk.textContent = 'Next'; sk.dataset.t = 'next'; sk.classList.add('on'); }
  const sc = body.querySelector('.tscore'); if (sc) sc.replaceChildren('Score ', h('b', String(T.score)), T.streak > 1 ? ` · ${T.streak} in a row` : '');
  if (T.kind === 'lesson' && T.step === LESSONS.length) f.textContent = 'Lessons done. From here on: challenges, questions and tips, for as long as you like.';
  clearTimeout(T.auto); T.auto = setTimeout(() => { if (T.on && T.done) nextItem(); }, T.kind === 'lesson' && T.step === LESSONS.length ? 4200 : 2200);
}
function onClick(e) {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.t === 'next') { clearTimeout(T.auto); if (T.kind === 'tip') T.score += 1; keep(); nextItem(); return; }
  if (b.dataset.t === 'skip') { T.streak = 0; if (T.kind === 'lesson') T.step++; keep(); nextItem(); return; }
  if (b.dataset.t === 'glossary') { T.kind = 'glossary'; show(); return; }
  if (b.dataset.t === 'reset') { T.step = 0; T.score = 0; T.streak = 0; T.bag = []; keep(); nextItem(); return; }
  if (b.dataset.t === 'tour') { SCHOOL.tour(); return; }
  if (b.dataset.t === 'close') { SCHOOL.toggle(false); return; }
  if (b.dataset.ans != null && !T.done) {
    const right = +b.dataset.ans === T.cur.c, body = H.el.querySelector('.tbody'), f = body.querySelector('.tfeed');
    body.querySelectorAll('.opt').forEach((o) => { o.disabled = true; if (+o.dataset.ans === T.cur.c) o.classList.add('right'); });
    if (right) { win(5); f.textContent = 'Right. ' + T.cur.why; clearTimeout(T.auto); }
    else { b.classList.add('wrong'); T.done = true; T.streak = 0; f.className = 'tfeed bad'; f.textContent = 'Not quite. ' + T.cur.why; const sk = body.querySelector('[data-t=skip]'); sk.textContent = 'Next'; sk.dataset.t = 'next'; sk.classList.add('on'); }
  }
}
function check() {
  if (!H || !T.on || T.done || !T.cur || (T.kind !== 'lesson' && T.kind !== 'task')) return;
  const s = H.snap(), c = T.cur;
  if (typeof c.say === 'function') { const p = H.el.querySelector('.tsay'), t = c.say(s); if (p && p.textContent !== t) { p.textContent = t; light(typeof c.hi === 'function' ? c.hi(s) : c.hi); } }
  if (c.ok(s, T.s0, T.mem)) win(10);
}

// ---- the tour: a spotlight and a card, step by step
let spot = null, card = null;
function tourStep(i) {
  if (i < 0 || i >= TOUR.length) { tourEnd(); return; }
  T.tourAt = i;
  const st = TOUR[i], el = document.querySelector(st.sel);
  if (!el) { tourStep(i + 1); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(() => {
    const r = el.getBoundingClientRect();
    if (!spot) { spot = h('div.tour-spot'); document.body.append(spot); }
    Object.assign(spot.style, { left: r.left - 8 + 'px', top: r.top - 8 + 'px', width: r.width + 16 + 'px', height: r.height + 16 + 'px' });
    if (card) card.remove();
    card = h('div.tour-card', h('b', `${i + 1} / ${TOUR.length} · ${st.title}`), h('p', st.text),
      h('div.row', h('button.gbtn.sm', { onclick: tourEnd }, 'Stop'), h('div.row', h('button.gbtn.sm', { onclick: () => tourStep(i - 1), disabled: i === 0 }, 'Back'), h('button.gbtn.sm.on', { onclick: () => tourStep(i + 1) }, i === TOUR.length - 1 ? 'Done' : 'Next'))));
    document.body.append(card);
    const cw = Math.min(360, innerWidth - 32), below = r.bottom + 12 + 180 < innerHeight;
    Object.assign(card.style, { left: Math.max(16, Math.min(innerWidth - cw - 16, r.left)) + 'px', top: (below ? r.bottom + 12 : Math.max(16, r.top - 190)) + 'px' });
  }, 350);
}
function tourEnd() { spot?.remove(); card?.remove(); spot = null; card = null; T.tourAt = -1; document.removeEventListener('keydown', tourKeys); }
function tourKeys(e) { if (T.tourAt < 0) return; if (e.key === 'Escape') tourEnd(); if (e.key === 'ArrowRight' || e.key === 'Enter') tourStep(T.tourAt + 1); if (e.key === 'ArrowLeft') tourStep(T.tourAt - 1); }

export const SCHOOL = {
  attach(hooks) {
    H = hooks;
    try { const saved = JSON.parse(localStorage.getItem(KEY) || '{}'); T.step = saved.step || 0; T.score = saved.score || 0; T.on = !!saved.on; } catch { /* fresh */ }
    clear(H.el);
    H.el.append(h('div.tbody'), h('div.tside',
      h('button.gbtn.sm', { dataset: { t: 'tour' }, title: 'The spotlight walk round every control' }, 'Tour'),
      h('button.gbtn.sm', { dataset: { t: 'glossary' } }, 'Words'),
      h('button.gbtn.sm', { dataset: { t: 'reset' }, title: 'Start the lessons again and clear the score' }, 'Start over'),
      h('button.gbtn.sm', { dataset: { t: 'close' } }, 'Close')));
    H.el.addEventListener('click', onClick);
    T.timer = setInterval(check, 300);
    if (T.on) SCHOOL.toggle(true);
  },
  detach() { clearInterval(T.timer); clearTimeout(T.auto); tourEnd(); light(''); H = null; },
  toggle(force) {
    if (!H) return;
    T.on = force === undefined ? !T.on : !!force; keep();
    H.el.hidden = !T.on;
    document.getElementById('dj-school')?.classList.toggle('on', T.on);
    if (T.on) nextItem(); else light('');
  },
  tour() { if (!H) return; document.addEventListener('keydown', tourKeys); tourStep(0); },
};
