import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATES_ROOT = path.resolve(__dirname, '../../templates');

const SUPPORTED_TEMPLATES = new Set(['godot4-2d']);
const SKIP_NAMES = new Set(['.godot', '.git', '.DS_Store', 'node_modules']);

/**
 * Parse a resolution string like "1920x1080" into validated integer tuple [width, height].
 */
export function parseResolution(resStr = '1920x1080') {
  if (typeof resStr !== 'string') {
    throw new Pilot2DError('Invalid --resolution: expected WxH string (e.g. 1920x1080)', 2, 'USAGE_ERROR');
  }
  const m = resStr.trim().match(/^(\d{2,5})x(\d{2,5})$/i);
  if (!m) {
    throw new Pilot2DError(
      `Invalid --resolution "${resStr}": expected WxH integer format (e.g. 1920x1080)`,
      2,
      'USAGE_ERROR',
    );
  }
  const width = Number.parseInt(m[1], 10);
  const height = Number.parseInt(m[2], 10);
  if (width < 64 || width > 16384 || height < 64 || height > 16384) {
    throw new Pilot2DError(
      `Invalid --resolution "${resStr}": width and height must be integers in [64, 16384]`,
      2,
      'USAGE_ERROR',
    );
  }
  return [width, height];
}

function collectTemplateFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const absPath = path.join(currentDir, entry.name);
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(`Template contains unexpected symlink: "${entry.name}"`, 2, 'SYMLINK_ESCAPE');
    }
    if (stat.isDirectory()) {
      collectTemplateFiles(rootDir, absPath, out);
    } else if (stat.isFile()) {
      const relPath = path.relative(rootDir, absPath).split(path.sep).join('/');
      out.push({ absPath, relPath });
    }
  }
  return out;
}

/**
 * Safely scaffold a pilot2d starter project into targetDir using containment guards.
 */
export function scaffoldProject({
  targetDir,
  template = 'godot4-2d',
  resolution = '1920x1080',
  force = false,
} = {}) {
  assertNoNullByte(targetDir, 'target directory');
  if (!SUPPORTED_TEMPLATES.has(template)) {
    throw new Pilot2DError(
      `Unknown template "${template}". Supported templates: ${[...SUPPORTED_TEMPLATES].join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  const [width, height] = parseResolution(resolution);

  const resolvedTarget = path.resolve(targetDir);
  let targetExists = false;
  try {
    const stat = fs.lstatSync(resolvedTarget);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        `Path containment violation: refusing to initialize through symlink target directory`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError(`Target path exists and is not a directory`, 2, 'NOT_DIR');
    }
    targetExists = true;
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect target directory: ${err.message}`, 2, 'IO_ERROR');
    }
  }

  if (targetExists) {
    const existingEntries = fs.readdirSync(resolvedTarget).filter((n) => n !== '.DS_Store');
    if (existingEntries.length > 0 && !force) {
      throw new Pilot2DError(
        `Target directory is not empty (${existingEntries.length} item(s)). Pass --force to overwrite template files.`,
        1,
        'DIR_NOT_EMPTY',
      );
    }
  }

  const templateDir = path.join(TEMPLATES_ROOT, template);
  if (!fs.existsSync(templateDir)) {
    throw new Pilot2DError(`Template directory missing for "${template}"`, 2, 'TEMPLATE_MISSING');
  }

  const files = collectTemplateFiles(templateDir).sort((a, b) => a.relPath.localeCompare(b.relPath));
  ensureDir(resolvedTarget);

  const projectSlug = sanitizeFileStem(path.basename(resolvedTarget), 'pilot2d-project');
  const filesWritten = [];

  for (const item of files) {
    const outRelPath = item.relPath === 'gitignore.tmpl' ? '.gitignore' : item.relPath;
    const rawBuf = fs.readFileSync(item.absPath);
    if (item.relPath === 'project.godot') {
      const rendered = rawBuf
        .toString('utf8')
        .replaceAll('__PILOT2D_WIDTH__', String(width))
        .replaceAll('__PILOT2D_HEIGHT__', String(height))
        .replace('config/name="pilot2d-godot4-project"', `config/name="${projectSlug}"`);
      writeFileContained(resolvedTarget, outRelPath, rendered, 'utf8');
    } else {
      writeFileContained(resolvedTarget, outRelPath, rawBuf);
    }
    filesWritten.push(outRelPath);
  }

  return {
    ok: true,
    template,
    resolution: [width, height],
    targetName: path.basename(resolvedTarget),
    fileCount: filesWritten.length,
    filesWritten,
  };
}
