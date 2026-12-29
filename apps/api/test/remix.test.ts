import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TELIOS_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'telios-remix-test-'));

process.env.TELIOS_PROVIDER = 'none';   // no model: nothing is described

const { GOALS, REMIX_DENOISE, REMIX_LEVELS, REMIX_STEPS, REMIX_STYLE, WHOLE_DENOISE, cleanOptions, goalOf, isRemix, madeAsLine, remixesToSvg, remixLevelOf, denoiseOf, findStyle, mainFile, settingRows, styleChoices } = await import('@telios/shared');
const sharp = (await import('sharp')).default;
const { traceToSvg } = await import('../src/restyle/trace-svg.ts');
const { cleanAnswer } = await import('../src/restyle/read.ts');
const { askFor, instructionsFor, readRemix } = await import('../src/restyle/remix.ts');
const { lookWords, restylePrompt } = await import('../src/restyle/prompt.ts');
const { restyleWorkflow } = await import('../src/comfy/workflows.ts');

const DESCRIBED = 'A black ink tattoo flash design of a hibiscus flower in tribal style, solid black on a plain white background, vertical composition. Thick tapering S-curves and spiral curls fill the lower two-thirds';

test('Remix is a style of an illustration only, named Remix, with no words of its own, and is not rotated through', () => {
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE }).style, REMIX_STYLE);
  for (const type of ['vector', 'trace', 'cutout']) assert.equal(cleanOptions({ type, style: REMIX_STYLE }).style, '', type);
  assert.equal(findStyle(REMIX_STYLE)?.label, 'Remix');
  assert.equal(findStyle(REMIX_STYLE)?.art, null);
  assert.ok(!styleChoices('illustration').includes(REMIX_STYLE));
  assert.deepEqual(lookWords(cleanOptions({ type: 'illustration', style: REMIX_STYLE })), [], 'no "In this style" sentence');
});

test('the prompt is the model\'s description of the picture, its ground in it, whatever ground is chosen; a theme and the user\'s words follow it', () => {
  for (const background of ['original', 'white', 'black']) {
    assert.equal(restylePrompt(cleanOptions({ type: 'illustration', style: REMIX_STYLE, background }), undefined, undefined, DESCRIBED), `${DESCRIBED}.`, background);
  }
  const p = restylePrompt(cleanOptions({ type: 'illustration', style: REMIX_STYLE, theme: 'egyptian', notes: 'thin lines' }), undefined, undefined, DESCRIBED);
  assert.ok(p.startsWith(`${DESCRIBED}. `), p);
  assert.match(p, /themed, with .* motifs and ornament\. thin lines\.$/);
  assert.doesNotMatch(p, /variation|In this style|Isolated/);
});

test('Draw it whole is not offered with Remix, which draws from its own description of the picture', () => {
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, whole: true }).whole, false);
  assert.equal(cleanOptions({ type: 'illustration', style: 'art-deco', whole: true }).whole, true, 'it stays with any art style');
});

test('Remix to SVG has no file type to choose: it is taken as its SVG, with the drawing beside it as a PNG', () => {
  const o = cleanOptions({ type: 'illustration', style: REMIX_STYLE, format: 'webp' });
  assert.equal(o.format, 'png');
  assert.deepEqual(mainFile({ options: o, files: { svg: 'x/result.svg' } }), { format: 'svg', also: 'png' });
  assert.equal(cleanOptions({ type: 'illustration', style: 'art-deco', format: 'webp' }).format, 'webp', 'an art style keeps its choice');
});

test('Remix to SVG has three levels, Detailed by default: each describes less and posterizes the trace further', async () => {
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE }).remixLevel, 'detailed');
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixLevel: 'simple' }).remixLevel, 'simple');
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixLevel: 'nonsense' }).remixLevel, 'detailed');
  assert.deepEqual(REMIX_LEVELS.map((l) => [l.value, l.colors, l.smooth]), [['detailed', 8, 'light'], ['medium', 4, 'strong'], ['simple', 3, 'strong']]);
  // the words asked for, and what is left out
  assert.match(instructionsFor('detailed'), /120 to 200 words/);
  assert.match(instructionsFor('medium'), /60 to 100 words/);
  assert.match(instructionsFor('medium'), /Leave out small parts/);
  assert.match(instructionsFor('simple'), /30 to 50 words/);
  assert.match(instructionsFor('simple'), /bold simple flat shapes/);
  for (const level of ['detailed', 'medium', 'simple'] as const) {
    assert.match(instructionsFor(level), /on a plain white background/, level);
    assert.doesNotMatch(instructionsFor(level), /\$\{/, `${level}: no placeholder left`);
  }
  // a drawing in six colors, posterized to three at Simple
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telios-remix-level-'));
  const six = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#fff"/>' +
    ['#c0392b', '#e67e22', '#f1c40f', '#27ae60', '#2980b9', '#1d1a17'].map((c, i) => `<rect x="${20 + i * 45}" y="40" width="40" height="120" fill="${c}"/>`).join('') + '</svg>');
  await sharp(six).png().toFile(path.join(dir, 'drawn.png'));
  const level = remixLevelOf({ remixLevel: 'simple' });
  const traced = await traceToSvg(path.join(dir, 'drawn.png'), dir, cleanOptions({ type: 'illustration', style: REMIX_STYLE, background: 'white', cleanup: level.smooth }), level.colors);
  assert.ok(traced.layers.length <= 3, `${traced.layers.length} layers`);
  fs.rmSync(dir, { recursive: true, force: true });
  // the details say which level
  const settings = { model: 'flux', width: 832, height: 1296, steps: 48, denoise: 1, guidance: 3.5, sampler: 'euler', scheduler: 'simple', easycache: 0, remix: { description: 'A drawing.' } };
  const rows = settingRows({ options: cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixLevel: 'medium' }), settings, seed: 1 } as any);
  assert.equal(rows.find((r) => r.label === 'Level')!.value, 'Medium');
});

test('every level begins with the kind of piece and its outline, so a corner, a border or a divider is not drawn as a whole frame', () => {
  for (const level of REMIX_LEVELS.map((l) => l.value)) {
    const said = instructionsFor(level);
    assert.match(said, /Begin the first sentence with what kind of piece it is and its outline/, level);
    assert.match(said, /\(1\) what kind of piece it is and its outline/, level);
    assert.match(said, /frame corner \(only one corner: an L-shape/, level);
    assert.match(said, /the rest of the page is plain white; call it a corner piece, a border strip or a divider, never a frame/, level);
  }
});

test('without a model nothing is described (the job refuses to draw it then)', async () => {
  assert.equal(await readRemix(Buffer.from('not a picture')), null);
});

test(`it is drawn on a blank canvas, without the picture, at ${REMIX_DENOISE} in ${REMIX_STEPS} steps whatever the quality or how closely it follows`, () => {
  assert.equal(REMIX_STEPS, 48);
  assert.equal(REMIX_DENOISE, 1);
  for (const closeness of ['close', 'balanced', 'loose']) assert.equal(denoiseOf(cleanOptions({ type: 'illustration', style: REMIX_STYLE, closeness })), 1, closeness);
  assert.deepEqual(['close', 'balanced', 'loose'].map((closeness) => denoiseOf(cleanOptions({ type: 'illustration', style: '', closeness }))), [0.4, 0.5, 0.6], 'other illustrations keep theirs');
  assert.equal(denoiseOf(cleanOptions({ type: 'illustration', style: REMIX_STYLE, whole: true })), WHOLE_DENOISE, 'Draw it whole is drawn as a whole figure');
  const flux = { unet: 'flux.gguf', t5: 't5', clipL: 'clip_l', vae: 'ae', guidance: 3.5, sampler: 'euler', scheduler: 'simple', easycache: 0 };
  const w = restyleWorkflow(flux as any, { prompt: DESCRIBED, width: 832, height: 1296, steps: 48, denoise: 1, seed: 1, blank: true });
  assert.deepEqual(w['7'], { class_type: 'EmptySD3LatentImage', inputs: { width: 832, height: 1296, batch_size: 1 } });
  assert.ok(!Object.values(w).some((n: any) => n.class_type === 'LoadImage'), 'no picture is loaded');
  assert.equal(w['8'].inputs.denoise, 1);

  const o = cleanOptions({ type: 'illustration', style: REMIX_STYLE, quality: 'fast' });
  assert.match(settingRows({ options: o } as any).find((r) => r.label === 'Drawn at')!.value, /, 48 steps$/);
  const settings = { model: 'flux', width: 832, height: 1296, steps: 48, denoise: 1, guidance: 3.5, sampler: 'euler', scheduler: 'simple', easycache: 0, remix: { description: DESCRIBED } };
  const rows = settingRows({ options: o, settings, seed: 1, size: [832, 1296] } as any);
  assert.equal(rows.find((r) => r.label === 'Drawn from')!.value, 'a description of the picture, on a blank canvas: denoise 1');
  assert.equal(rows.find((r) => r.label === 'Described as')!.value, DESCRIBED);
  assert.ok(!rows.some((r) => r.label === 'Follow the original'), 'how closely it follows does not apply');
});

test('a remix is taken as its SVG, with the drawing beside it; without an SVG (the trace failed) as the drawing', () => {
  const options = cleanOptions({ type: 'illustration', style: REMIX_STYLE, format: 'webp' });
  assert.deepEqual(mainFile({ options, files: { svg: 'x/result.svg' } }), { format: 'svg', also: 'png' });
  assert.deepEqual(mainFile({ options, files: {} }), { format: 'png' });
  const settings = { model: 'flux', width: 1024, height: 1024, steps: 48, denoise: 1, guidance: 3.5, sampler: 'euler', scheduler: 'simple', easycache: 0, vector: { colors: 1 } };
  assert.equal(settingRows({ options, settings, seed: 1 } as any).find((r) => r.label === 'Vector')!.value, 'the drawing traced into 1 flat color, one SVG layer each');
});

test('what ComfyUI drew (black ink on white) is traced into an SVG of its ink, the white cleared', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telios-remix-trace-'));
  const drawn = path.join(dir, 'result.png');
  const ink = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#fff"/><circle cx="120" cy="90" r="50" fill="none" stroke="#000" stroke-width="12"/><path d="M120 140 C 110 180 140 200 120 230" fill="none" stroke="#000" stroke-width="10"/></svg>');
  await sharp(ink).png().toFile(drawn);
  const traced = await traceToSvg(drawn, dir, cleanOptions({ type: 'illustration', style: REMIX_STYLE, background: 'white' }));
  const svg = fs.readFileSync(path.join(dir, 'layered.svg'), 'utf8');
  assert.match(svg, /^<\?xml|^<svg/);
  assert.ok(traced.layers.length >= 1, 'at least the ink');
  assert.ok(traced.layers.some((l) => /^#[0-3]/.test(l.color)), `a dark ink layer: ${traced.layers.map((l) => l.color)}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the model\'s answer is one run of prose: lines joined, quotes taken off, cut at a sentence when too long', () => {
  const read = 'A black ink line drawing of a lily with three open blooms on a plain white background';
  assert.equal(cleanAnswer(`"${read}."\n`, 400), `${read}.`);
  assert.equal(cleanAnswer('A drawing.\nOf a rose.', 400), 'A drawing. Of a rose.');
  assert.equal(cleanAnswer('  ', 400), null);
  assert.equal(cleanAnswer('First sentence here. Second one that runs on.', 30), 'First sentence here.');
});

test('Remix to Image sits beside Remix to SVG under Make something new: the same remix, kept as the picture drawn', () => {
  const ids = GOALS.filter((g) => g.group === 'new').map((g) => g.id);
  assert.deepEqual(ids.slice(0, 2), ['remix', 'remix-image']);
  const image = GOALS.find((g) => g.id === 'remix-image')!;
  assert.equal(image.label, 'Remix to Image');
  assert.equal(image.style, REMIX_STYLE);
  assert.equal(goalOf(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image' }))!.id, 'remix-image');
  assert.equal(goalOf(cleanOptions({ type: 'illustration', style: REMIX_STYLE }))!.id, 'remix', 'a remix is an SVG unless an image is asked for');
  // a result made before Remix to Image has no remixTo, and was an SVG
  assert.equal(goalOf({ type: 'illustration', style: REMIX_STYLE })!.id, 'remix');
  assert.equal(goalOf(cleanOptions({ type: 'illustration', style: 'art-deco' }))!.id, 'illustration');
  assert.equal(madeAsLine(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image', theme: 'egyptian' })).split(' \u00b7 ')[0], 'Remix to Image');
});

test('Remix to Image is drawn as Remix to SVG is, and is not traced', () => {
  const o = cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image' });
  assert.ok(isRemix(o));
  assert.ok(!remixesToSvg(o));
  assert.ok(remixesToSvg(cleanOptions({ type: 'illustration', style: REMIX_STYLE })));
  assert.equal(denoiseOf(o), REMIX_DENOISE);
  assert.match(settingRows({ options: o } as any).find((r) => r.label === 'Drawn at')!.value, /, 48 steps$/);
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image', whole: true }).whole, false);
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image', remixLevel: 'simple' }).remixLevel, 'simple', 'it has the levels too');
  for (const l of REMIX_LEVELS) assert.doesNotMatch(l.drawnHint, /trace|colors|SVG/, `${l.value}: an image is not traced`);
});

test('Remix to Image keeps its file type, and is on white unless another ground is chosen', () => {
  const webp = cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image', format: 'webp' });
  assert.equal(webp.format, 'webp');
  assert.deepEqual(mainFile({ options: webp, files: {} }), { format: 'webp' });
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image' }).background, 'white', 'drawn on white: no ground of the picture to keep');
  for (const background of ['transparent', 'white', 'black', 'green']) {
    assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'image', background }).background, background);
  }
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, background: 'original' }).background, 'original', 'Remix to SVG unchanged');
  assert.equal(cleanOptions({ type: 'illustration', style: 'art-deco', remixTo: 'image' }).remixTo, 'svg', 'only a remix has one');
  assert.equal(cleanOptions({ type: 'illustration', style: REMIX_STYLE, remixTo: 'nonsense' }).remixTo, 'svg');
});

test('the user\'s notes are given to the model with the picture, so the subject they name is what is described', () => {
  assert.match(askFor('medium', 'The subject is one skateboard'), /^Describe this design\. .*"The subject is one skateboard".*that is what it is/);
  assert.equal(askFor('medium', '  '), 'Describe this design.');
  assert.equal(askFor('detailed'), 'Describe this design closely.');
});
