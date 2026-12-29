// One result drawn: the input's picture redrawn by ComfyUI in the chosen type, style and theme,
// its background made clear if asked, sized, and given
// its screen copies. Runs in the job worker, one at a time: there is one GPU.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { BACKGROUND_HEX, REMIX_STEPS, denoiseOf, isRemix, remixesToSvg, remixLevelOf, findStyle, isOffered, qualityOf, typeInfo, wantsStyleReference, wholeAspect, type DrawSettings, type RestyleResult } from '@telios/shared';
import { provider } from '../engine/llm.ts';
import { python } from '../python.ts';
import { comfy } from '../comfy/client.ts';
import { cutoutWorkflow, drawSize, restyleWorkflow, upscaleWorkflow } from '../comfy/workflows.ts';
import { KEY_HEX, lookWords, restylePrompt, type KeyColor } from './prompt.ts';
import { referenceFor } from './references.ts';
import { readWholeFigure } from './whole.ts';
import { traceToSvg } from './trace-svg.ts';
import { readRemix } from './remix.ts';
import { stagesOf } from './progress.ts';
import { getInput, rel, resultDir, updateResult } from './store.ts';

export const MAX_SIDE = 8192;
/** The least a key-color cutout must clear of the picture to count as having found a backdrop. */
const MIN_CLEAR = 0.05;

/** The size a result is kept at, from the size it was drawn at. */
export function targetSize(size: RestyleResult['options']['size'], drawn: [number, number], original?: [number, number]): [number, number] {
  let [w, h] = drawn;
  if (size === '2x') [w, h] = [w * 2, h * 2];
  else if (size === '4x') [w, h] = [w * 4, h * 4];
  else if (size === 'original' && original?.[0] && original[1]) [w, h] = original;
  const k = Math.min(1, MAX_SIDE / Math.max(w, h));
  return [Math.round(w * k), Math.round(h * k)];
}

/** The sizes a picture is drawn and kept at. */
export function drawnSizes(picture: [number, number], o: Pick<RestyleResult['options'], 'size' | 'type' | 'quality'>, original?: [number, number]) {
  const [w, h] = drawSize(picture[0] / picture[1], qualityOf(o).size);
  const [tw, th] = targetSize(o.size, [w, h], original);
  return { w, h, tw, th };
}

/** The sizes a whole figure (Draw it whole) is drawn and kept at: a 2:3 or 3:2 canvas as chosen, whatever shape the picture was. "Same size as
 * the original" has no meaning here (the shape is new, and a small source would shrink a whole figure to a few hundred
 * pixels: a face of 40), so it keeps what was drawn. */
export function wholeSizes(o: Pick<RestyleResult['options'], 'size' | 'type' | 'quality'> & { ratio?: RestyleResult['options']['ratio'] }) {
  const [w, h] = drawSize(wholeAspect(o), qualityOf(o).size);
  const [tw, th] = targetSize(o.size === 'original' ? 'drawn' : o.size, [w, h]);
  return { w, h, tw, th };
}

/** A picture with a mask (white kept) as its transparency. Opaque first and the mask joined after, in two
 * steps: in one, sharp strips the alpha that was just joined. */
export async function withMask(png: Buffer, mask: Buffer) {
  const { width, height } = await sharp(png).metadata();
  const alpha = await sharp(mask).greyscale().resize(width, height).raw().toBuffer();
  const opaque = await sharp(png).removeAlpha().png().toBuffer();
  return sharp(opaque).joinChannel(alpha, { raw: { width: width!, height: height!, channels: 1 } }).png().toBuffer();
}

/** The least and the most of a picture a subject's mask may cover for it to count as a subject found. */
const SUBJECT_SHARE: [number, number] = [0.02, 0.98];

/** A picture's subject, by the model's mask of it, on flat white. FLUX keeps the ground it is given
 * (a prompt asking for a white background does nothing to a photographed hallway, at any strength),
 * so a redraw that starts on white has a white ground and no background of its own to keep. A mask
 * that finds no subject, or all of the picture, leaves the picture as it is. */
export async function subjectOnWhite(png: Buffer, mask: Buffer): Promise<{ png: Buffer; cut: boolean }> {
  const { width, height } = await sharp(png).metadata();
  const m = await sharp(mask).greyscale().resize(width, height).raw().toBuffer();
  let kept = 0;
  for (const v of m) if (v > 127) kept++;
  const share = kept / m.length;
  if (share < SUBJECT_SHARE[0] || share > SUBJECT_SHARE[1]) return { png, cut: false };
  return { png: await sharp(await withMask(png, mask)).flatten({ background: BACKGROUND_HEX.white }).png().toBuffer(), cut: true };
}

/** A result's screen copies: a thumbnail for the grid and a large view for the viewer. */
export async function screenCopies(png: Buffer, dir: string) {
  await sharp(png).resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(dir, 'thumb.webp'));
  await sharp(png).resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toFile(path.join(dir, 'view.webp'));
}

export async function drawResult(id: string, signal: AbortSignal) {
  const r = updateResult(id, (x) => { x.status = 'running'; x.stage = 'Starting'; delete x.progress; x.startedAt = new Date().toISOString(); delete x.error; });
  if (!r) return;
  const dir = resultDir(id);
  const o = r.options;
  if (o.type === 'vector' || o.type === 'trace' || !isOffered(o.type)) {   // drawn by the model (vector.ts) or traced (trace.ts), and never sent here; a retired type is not drawn again
    const why = o.type === 'trace' ? 'A trace is made by the worker, not by ComfyUI.' : o.type === 'vector' ? 'A flat SVG is drawn by the model, not by ComfyUI.'
      : `${typeInfo(o.type).label} is no longer offered: choose Illustration, Trace or Flat SVG.`;
    updateResult(id, (x) => { x.status = 'failed'; delete x.stage; delete x.progress; x.error = why; });
    return;
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `telios-${id}-`));
  try {
    const info = await comfy().info();
    if (!info.ready || !info.flux) throw new Error(info.detail || 'ComfyUI is not ready.');
    const source = fs.readFileSync(path.join(dir, 'source.png'));
    const meta = await sharp(source).metadata();

    const input = getInput(r.inputId);
    const quality = qualityOf(o);
    // every step runs: EasyCache skips the steps of a short img2img run unpredictably, so the same settings
    // came out sharp one time and soft the next (whatever the server's own setting is)
    const flux = { ...info.flux, easycache: 0 };

    // a picture of something (a character, an object) is cut out of its ground by a model, before it is
    // redrawn (so it starts on flat white) and after (so it ends on the ground asked for: clear, white,
    // black or green); without a model it is drawn on a flat key color, green (blue if the picture has
    // greens), and cut out by color. With no ground chosen (the original's own) nothing is cut out at all.
    // Remix: the model describes the picture closely and that is drawn on a blank canvas, in its own steps whatever the quality,
    // then traced into an SVG (Remix to SVG) or kept as drawn (Remix to Image); Draw it whole is drawn as any whole figure
    const remixing = isRemix(o);
    const tracing = remixesToSvg(o);
    const removal = info.backgroundRemoval;
    const keep = o.background === 'original';
    // a remix is cleared from white by color, never by the model (see below)
    const byModel = !!removal && !keep && !remixing;
    if (o.whole && !provider().provider) throw new Error('Draw it whole needs a model, to describe the whole figure before it is drawn.');
    if (remixing && !provider().provider) throw new Error('Remix needs a model, to describe the picture before it is drawn.');
    const { w, h, tw, th } = o.whole ? wholeSizes(o) : drawnSizes([meta.width!, meta.height!], o, input?.originalSize);
    // a remix is not drawn on a key color (nothing of the picture is drawn from): it is asked for on white, and cleared from white by
    // its trace (Remix to SVG) or by color round the outside (Remix to Image, on any ground but white), never by the model (a subject
    // model keeps a tinted part of an ink drawing and drops a plain white one, so half of the drawing came out clear and half white)
    const clearing = !keep && (remixing ? !tracing && o.background !== 'white' : o.background !== 'white' || byModel);
    const byColor = clearing && !removal && !remixing;
    const enlarges = tw > w && o.enhance && info.upscalers.length > 0;
    const steps = remixing ? REMIX_STEPS : quality.steps;
    // the stages this picture goes through, so the progress bar knows its way
    const stage = stagesOf(id, [
      { label: 'Preparing the picture', seconds: 2 },
      ...(o.whole ? [{ label: 'Describing the whole figure', seconds: 4 }] : []),
      ...(remixing ? [{ label: 'Describing the picture', seconds: 6 }] : []),
      ...(byModel && !o.whole && !remixing ? [{ label: 'Cutting the subject out', seconds: 4 }] : []),
      { label: 'Drawing', seconds: Math.round(28 * steps / 20) },
      ...(clearing ? [{ label: 'Clearing the background', seconds: byModel ? 4 : 2 }] : []),
      ...(enlarges ? [{ label: 'Enlarging', seconds: 15 }] : []),
      ...(tracing ? [{ label: 'Tracing to SVG', seconds: 8 }] : []),
      { label: 'Finishing', seconds: 2 },
    ]);

    stage('Preparing the picture');
    const key: KeyColor | null = byColor ? (await python(['pickkey', path.join(dir, 'source.png')])).color : null;
    // Draw it whole: the model describes the figure full-length, and that is the prompt (a prompt that only says
    // "a variation of the picture" cannot make a body from a head and a chest)
    let lead: string | undefined;
    if (o.whole) {
      stage('Describing the whole figure');
      lead = (await readWholeFigure(source, signal, lookWords(o))) ?? undefined;
      if (!lead) throw new Error('Draw it whole needs the model to describe the figure, and it could not: try again.');
    }
    let remix: string | undefined;
    if (remixing) {
      stage('Describing the picture');
      remix = (await readRemix(source, signal, o.remixLevel, o.notes)) ?? undefined;
      if (!remix) throw new Error('Remix needs the model to describe the picture, and it could not: try again.');
    }
    const warnings: string[] = [];
    const prompt = restylePrompt(o, key ?? undefined, lead, remix);
    const seed = r.seed ?? crypto.randomInt(2 ** 31);
    updateResult(id, (x) => { x.prompt = prompt; x.seed = seed; });

    // a scan's gray or yellowed paper, made white first: redrawn, it would stay gray (a picture that keeps its own
    // ground is drawn as it is)
    let ground = path.join(dir, 'source.png');
    if (!keep && !remixing) {
      await python(['whiten', ground, path.join(scratch, 'white.png')]);
      ground = path.join(scratch, 'white.png');
    }
    if (key) {
      // FLUX keeps the ground it is given, so the picture starts on the key color, not on white
      ground = path.join(scratch, 'ground.png');
      await python(['ground', path.join(scratch, 'white.png'), ground, '--color', KEY_HEX[key]]);
    }
    let startPicture: string | Buffer = ground;
    let startCutout = false;
    // (a whole figure is drawn from nothing, so the picture it starts from is not cut out; a remix starts from no picture at all)
    if (byModel && !o.whole && !remixing) {
      stage('Cutting the subject out');
      const whitened = fs.readFileSync(ground);
      const mask = await comfy().run(cutoutWorkflow(removal!), { 'picture.png': whitened }, signal);
      const on = await subjectOnWhite(whitened, mask);
      startPicture = on.png;
      startCutout = on.cut;
    }
    stage('Drawing');
    const start = remixing ? null : await sharp(startPicture).resize(w, h, { fit: 'cover' }).png().toBuffer();
    const denoise = denoiseOf(o);

    // a style FLUX only gets right from a picture in that style is drawn with its reference (USO
    // takes the picture's look, not its subject); without the picture, or the files USO needs, it is
    // drawn from words alone, and says so
    let style: { weight: number } | undefined;
    let reference: Buffer | undefined;
    if (wantsStyleReference(o)) {
      const ref = info.styleReference ? await referenceFor(o.style) : null;
      if (ref) { style = { weight: ref.weight }; reference = ref.png; }
      else {
        const lacking = info.styleReference ? `this server has no ${findStyle(o.style)?.label ?? o.style} reference picture yet` : "this server's ComfyUI does not have USO's style files";
        warnings.push(`Drawn without a style reference: ${lacking}, so the style comes from words alone.`);
      }
    }
    // what ComfyUI is given, kept with the result for the preview to show (the cutout and any enlargement are added below)
    const settings: DrawSettings = {
      model: flux.unet, width: w, height: h, steps, denoise, guidance: flux.guidance,
      sampler: flux.sampler, scheduler: flux.scheduler, easycache: flux.easycache,
      ...(style && { styleReference: { style: o.style, weight: style.weight } }),
      ...(startCutout && { startCutout }),
      ...(o.whole && { whole: { prompt } }),
      ...(remix && { remix: { description: remix } }),
    };
    updateResult(id, (x) => { x.settings = settings; });
    let png = await comfy().run(restyleWorkflow(flux, { prompt, width: w, height: h, steps, denoise, seed, style, blank: remixing }), { ...(start && { 'source.png': start }), ...(reference && { 'style.png': reference }) }, signal);

    if (clearing) {
      stage('Clearing the background');
      let cleared = true;
      if (byModel) {
        const mask = await comfy().run(cutoutWorkflow(removal!), { 'picture.png': png }, signal);
        png = await withMask(png, mask);
        settings.cutout = { by: 'model', with: removal! };
      } else if (key) {
        fs.writeFileSync(path.join(scratch, 'drawn.png'), png);
        const cut = await python(['chroma', path.join(scratch, 'drawn.png'), path.join(scratch, 'clear.png'), '--color', key]);
        cleared = cut.clear >= MIN_CLEAR;
        settings.cutout = cleared ? { by: 'color', with: `a flat ${key} backdrop` } : { by: 'none' };
        if (cleared) png = fs.readFileSync(path.join(scratch, 'clear.png'));
        else warnings.push(`The background was not cleared: the picture came out without a plain ${key} backdrop to cut it from.`);
      } else {
        fs.writeFileSync(path.join(scratch, 'drawn.png'), png);
        // a character or an object has no opening to cut out, as a frame has
        await python(['key', path.join(scratch, 'drawn.png'), path.join(scratch, 'clear.png'), '--no-window']);
        png = fs.readFileSync(path.join(scratch, 'clear.png'));
        settings.cutout = { by: 'color', with: 'white' };
      }
      if (cleared && o.background !== 'transparent' && o.background !== 'original') png = await sharp(png).flatten({ background: BACKGROUND_HEX[o.background] }).png().toBuffer();
    }

    if (enlarges) {
      // the upscaling model redraws fine detail as it enlarges; it works on color, so the
      // transparency is enlarged here and put back
      stage('Enlarging');
      const scale = Math.min(4, tw / w);
      const colors = await sharp(png).flatten({ background: o.background === 'black' ? '#000' : '#fff' }).png().toBuffer();
      const big = await comfy().run(upscaleWorkflow(info.upscalers[0], scale), { 'picture.png': colors }, signal);
      settings.enlargedWith = info.upscalers[0];
      const sized = sharp(big).resize(tw, th, { fit: 'fill' });
      png = clearing && o.background === 'transparent'
        ? await withMask(await sized.png().toBuffer(), await sharp(png).extractChannel('alpha').resize(tw, th, { fit: 'fill' }).png().toBuffer())
        : await sized.png().toBuffer();
    } else if (tw !== w || th !== h) {
      png = await sharp(png).resize(tw, th, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();
    }

    // a remix is wanted as a vector: what was drawn on white, traced into flat colors as Image to SVG traces a picture. The drawing
    // is kept too, clear where the trace is (its paper, and the paper inside it as the level asks), so the two match; if the trace
    // fails, the drawing is cleared from white round the outside and stays the result
    let svg = false;
    if (tracing) {
      stage('Tracing to SVG');
      const drawn = path.join(scratch, 'drawn.png');
      fs.writeFileSync(drawn, png);
      try {
        // posterized as far as the level asks: its colors, and its edges smoothed at least that much
        const level = remixLevelOf(o);
        const traced = await traceToSvg(drawn, scratch, { ...o, cleanup: level.smooth }, level.colors, path.join(scratch, 'clear.png'));
        fs.copyFileSync(path.join(scratch, 'layered.svg'), path.join(dir, 'result.svg'));
        settings.vector = { colors: traced.layers.length };
        svg = true;
      } catch (e) {
        if (signal.aborted) throw e;
        warnings.push(`The drawing could not be traced into an SVG (${(e as Error).message}), so it is kept as a picture only.`);
        await python(['key', drawn, path.join(scratch, 'clear.png'), '--no-window']);
      }
      png = fs.readFileSync(path.join(scratch, 'clear.png'));
      settings.cutout = { by: 'color', with: 'white' };
    }
    fs.writeFileSync(path.join(dir, 'result.png'), png);

    stage('Finishing');
    await screenCopies(png, dir);
    fs.rmSync(path.join(dir, 'source.png'), { force: true });
    updateResult(id, (x) => {
      x.status = 'done';
      x.settings = settings;
      if (warnings.length) x.warning = warnings.join(' ');
      delete x.stage; delete x.progress;
      x.finishedAt = new Date().toISOString();
      x.size = [tw, th];
      x.files = { png: rel(path.join(dir, 'result.png')), ...(svg && { svg: rel(path.join(dir, 'result.svg')) }), thumb: rel(path.join(dir, 'thumb.webp')), view: rel(path.join(dir, 'view.webp')), original: rel(path.join(dir, 'original.webp')) };
    });
  } catch (e) {
    const canceled = signal.aborted;
    updateResult(id, (x) => {
      x.status = canceled ? 'canceled' : 'failed';
      delete x.stage; delete x.progress;
      x.finishedAt = new Date().toISOString();
      if (!canceled) x.error = (e as Error).message;
    });
    if (!canceled) console.error('[restyle]', id, e);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
