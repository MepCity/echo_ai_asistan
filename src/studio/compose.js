import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * The club logo, composited onto a finished generation with ImageMagick (never drawn by the model).
 * The original file is only read; the result is a new PNG ("final") next to it. ImageMagick is called
 * with argument arrays (execFile, no shell). `run(args)` is injectable so tests need no ImageMagick.
 *
 * Logo files (deploy/oracle/brand, copied into the image by the Dockerfile):
 * - logo.png: navy lettering, for light backgrounds;
 * - logo-dark.png: light lettering, for dark backgrounds.
 * mu-logo.png / mu-logo-dark.png: the official Marmara Üniversitesi logo, for posters for official use.
 * Which one is used follows the average brightness of the corner the logo goes in.
 */

export const LOGO_CORNERS = ['alt-sag', 'alt-sol', 'ust-sag', 'ust-sol'];
export const DEFAULT_LOGO_CORNER = 'alt-sag';
/** Turkish name of a corner (approval card, answers). */
export const CORNER_NAMES = { 'alt-sag': 'sağ alt', 'alt-sol': 'sol alt', 'ust-sag': 'sağ üst', 'ust-sol': 'sol üst' };
/** English name of a corner, for the image prompt. */
export const CORNER_PROMPT = { 'alt-sag': 'bottom-right', 'alt-sol': 'bottom-left', 'ust-sag': 'top-right', 'ust-sol': 'top-left' };

/** Logo width as a share of the image width, and the margin from the edges as a share of the shorter side. */
export const LOGO_WIDTH_SHARE = 0.12;
export const LOGO_MARGIN_SHARE = 0.05;
/** Below this mean brightness (0..1, grey) the corner counts as dark and gets the light logo. */
export const DARK_THRESHOLD = 0.5;

/**
 * The logos add_logo can composite. `club`: logo.png / logo-dark.png. `university`: the official Marmara
 * Üniversitesi logo (mu-logo.png on light, mu-logo-dark.png on dark; the horizontal PNGs of the
 * university's own logo package, unchanged), wider so it stays readable in print.
 */
export const LOGO_KINDS = {
    club: { light: 'logo', dark: 'logo-dark', share: LOGO_WIDTH_SHARE },
    university: { light: 'mu-logo', dark: 'mu-logo-dark', share: 0.2 },
};
/** A logo the user sent (a sponsor's, another club's): fitted into this share of the width and of the height. */
export const CUSTOM_LOGO_WIDTH_SHARE = 0.18;
export const CUSTOM_LOGO_HEIGHT_SHARE = 0.09;

/** Where a user's logo goes: its own proportions, fitted into the custom box of `corner`, same margin as logoBox. */
export function customLogoBox({ width, height, corner, logoWidth, logoHeight }) {
    if (!LOGO_CORNERS.includes(corner)) throw new Error(`unknown logo corner ${corner}`);
    if (!(logoWidth > 0 && logoHeight > 0)) throw new Error('logo size unknown');
    const scale = Math.min((width * CUSTOM_LOGO_WIDTH_SHARE) / logoWidth, (height * CUSTOM_LOGO_HEIGHT_SHARE) / logoHeight);
    const w = Math.max(1, Math.round(logoWidth * scale));
    const h = Math.max(1, Math.round(logoHeight * scale));
    const margin = Math.round(Math.min(width, height) * LOGO_MARGIN_SHARE);
    return { x: corner.endsWith('sag') ? width - margin - w : margin, y: corner.startsWith('alt') ? height - margin - h : margin, width: w, height: h };
}

/** The corner the university logo takes when none is given: a top corner, away from the club logo. */
export const universityCornerFor = (clubCorner) => (clubCorner === 'ust-sol' ? 'ust-sag' : 'ust-sol');

export const DEFAULT_LOGO_DIR = fileURLToPath(new URL('../../deploy/oracle/brand/', import.meta.url));

function pngSize(bytes) {
    if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    return null;
}

/** Where the logo goes: { x, y, width, height } in pixels of a `width`x`height` image. */
export function logoBox({ width, height, corner = DEFAULT_LOGO_CORNER, logoWidth, logoHeight, share = LOGO_WIDTH_SHARE }) {
    if (!LOGO_CORNERS.includes(corner)) throw new Error(`unknown logo corner ${corner}`);
    const w = Math.max(1, Math.round(width * share));
    const h = Math.max(1, Math.round((w * logoHeight) / logoWidth));
    const margin = Math.round(Math.min(width, height) * LOGO_MARGIN_SHARE);
    const right = corner.endsWith('sag');
    const bottom = corner.startsWith('alt');
    return { x: right ? width - margin - w : margin, y: bottom ? height - margin - h : margin, width: w, height: h };
}

/** The logo variant for a corner of this mean brightness (0..1): the light logo on dark, the navy one on light. */
export const variantFor = (brightness) => (brightness < DARK_THRESHOLD ? 'logo-dark' : 'logo');

/** The ImageMagick binary: STUDIO_MAGICK, else `magick` (ImageMagick 7, Alpine), else `convert` (ImageMagick 6). */
export function findMagick(env = process.env) {
    if (env.STUDIO_MAGICK) return env.STUDIO_MAGICK;
    try {
        execFileSync('magick', ['-version'], { stdio: 'ignore', timeout: 10_000 });
        return 'magick';
    } catch {
        return 'convert';
    }
}

/** run(args) → Promise<stdout>: one ImageMagick call, arguments as an array, never through a shell. */
export function execFileRunner(binary = null, { timeoutMs = 60_000 } = {}) {
    let bin = binary;
    return (args) =>
        new Promise((done, fail) => {
            bin ??= findMagick();
            execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
                if (error) fail(new Error(`${bin} failed: ${String(stderr || error.message).trim().slice(0, 300)}`));
                else done(String(stdout));
            });
        });
}

export function createLogoCompositor({ logoDir = DEFAULT_LOGO_DIR, run = execFileRunner() } = {}) {
    const logos = {};
    function logo(variant) {
        if (!logos[variant]) {
            const file = join(logoDir, `${variant}.png`);
            const size = pngSize(readFileSync(file));
            if (!size) throw new Error(`${file} is not a PNG`);
            logos[variant] = { file, ...size };
        }
        return logos[variant];
    }

    /** Mean grey brightness (0..1) of a region of `input`. */
    async function brightness(input, box) {
        const out = await run([input, '-crop', `${box.width}x${box.height}+${box.x}+${box.y}`, '+repage', '-colorspace', 'Gray', '-format', '%[fx:mean]', 'info:']);
        const value = Number.parseFloat(String(out).trim());
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`brightness not readable: ${String(out).slice(0, 60)}`);
        return value;
    }

    return {
        /**
         * Writes `output` (PNG): `input` with the logos of `marks` ([{ kind, corner }]; by default the club
         * logo in `corner`). `input` is never changed. Each logo's variant follows the brightness of its own corner.
         * Returns { file, bytes, sha256, width, height, corner, variant, brightness, marks }; corner, variant and
         * brightness are the first mark's.
         */
        async apply({ input, output, width, height, corner = DEFAULT_LOGO_CORNER, marks = [{ kind: 'club', corner }] }) {
            if (!(width > 0 && height > 0)) throw new Error('image size unknown');
            if (!marks.length) throw new Error('no logo to composite');
            const placed = [];
            for (const mark of marks) {
                if (mark.kind === 'custom') {
                    // A file the caller has already checked (the gateway's userImagePath), with its pixel size.
                    if (placed.some((other) => other.corner === mark.corner)) throw new Error(`two logos in ${mark.corner}`);
                    const box = customLogoBox({ width, height, corner: mark.corner, logoWidth: mark.width, logoHeight: mark.height });
                    placed.push({ kind: 'custom', corner: mark.corner, variant: 'custom', brightness: null, box, file: mark.file });
                    continue;
                }
                const kind = LOGO_KINDS[mark.kind];
                if (!kind) throw new Error(`unknown logo kind ${mark.kind}`);
                if (!LOGO_CORNERS.includes(mark.corner)) throw new Error(`unknown logo corner ${mark.corner}`);
                if (placed.some((other) => other.corner === mark.corner)) throw new Error(`two logos in ${mark.corner}`);
                const shape = logo(kind.light);
                const box = logoBox({ width, height, corner: mark.corner, logoWidth: shape.width, logoHeight: shape.height, share: kind.share });
                const light = await brightness(input, box);
                const variant = light < DARK_THRESHOLD ? kind.dark : kind.light;
                placed.push({ kind: mark.kind, corner: mark.corner, variant, brightness: light, box, file: logo(variant).file });
            }
            const tmp = `${output}.tmp.png`;
            try {
                const layers = placed.flatMap(({ file, box }) => ['(', file, '-resize', `${box.width}x${box.height}!`, ')', '-geometry', `+${box.x}+${box.y}`, '-composite']);
                await run([input, ...layers, `png:${tmp}`]);
                const bytes = readFileSync(tmp);
                const size = pngSize(bytes);
                if (!size || size.width !== width || size.height !== height) throw new Error('composited image has the wrong size');
                renameSync(tmp, output);
                return { file: output, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), width, height, corner: placed[0].corner, variant: placed[0].variant, brightness: placed[0].brightness, marks: placed.map(({ kind, corner: at, variant }) => ({ kind, corner: at, variant })) };
            } finally {
                rmSync(tmp, { force: true });
            }
        },
    };
}
