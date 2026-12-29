import fs from 'node:fs';
import { resolveContainedPath } from '../security/safe-io.mjs';
import { decodePng } from '../imaging/png.mjs';
import { analyzeFrameImage, computeFrameDiffRatio } from '../visual/analyze.mjs';

/**
 * Deterministic pass/fail gate evaluator checking runtime, visual, palette, ROI,
 * and checkpoint-diff thresholds across telemetry + gate + optional art-bible & replay.
 */
export function evaluateRun({
  telemetry,
  gate,
  artBible = null,
  replay = null,
  framesDir = null,
  strictFps = false,
}) {
  const failures = [];
  const advisories = [];
  const runtimeChecks = [];
  const softwareRenderer = telemetry.remote?.softwareRenderer === true;

  // Runtime gates
  const checkRuntime = (id, actual, threshold, expectedText, ok, message, { advisoryOnSw = false } = {}) => {
    const isAdvisory = !ok && advisoryOnSw && softwareRenderer && !strictFps;
    if (isAdvisory) {
      const advisoryMsg = `[advisory-software-renderer] ${message} (measured honestly on software renderer; pass --strict-fps to enforce hard failure)`;
      runtimeChecks.push({
        id,
        actual,
        expected: expectedText,
        ok: false,
        advisory: true,
        status: 'advisory-software-renderer',
      });
      advisories.push({
        metric: id,
        observed: actual,
        threshold,
        status: 'advisory-software-renderer',
        message: advisoryMsg,
      });
      return;
    }
    runtimeChecks.push({ id, actual, expected: expectedText, ok });
    if (!ok) failures.push(message);
  };

  checkRuntime(
    'minAvgFps',
    telemetry.avgFps,
    gate.runtime.minAvgFps,
    `>= ${gate.runtime.minAvgFps}`,
    telemetry.avgFps >= gate.runtime.minAvgFps,
    `Runtime avgFps ${telemetry.avgFps} < gate minAvgFps ${gate.runtime.minAvgFps}`,
    { advisoryOnSw: true },
  );
  checkRuntime(
    'min1PctLowFps',
    telemetry.onePercentLowFps,
    gate.runtime.min1PctLowFps,
    `>= ${gate.runtime.min1PctLowFps}`,
    telemetry.onePercentLowFps >= gate.runtime.min1PctLowFps,
    `Runtime 1% low FPS ${telemetry.onePercentLowFps} < gate min1PctLowFps ${gate.runtime.min1PctLowFps}`,
    { advisoryOnSw: true },
  );
  checkRuntime(
    'maxRuntimeErrors',
    telemetry.runtimeErrors,
    gate.runtime.maxRuntimeErrors,
    `<= ${gate.runtime.maxRuntimeErrors}`,
    telemetry.runtimeErrors <= gate.runtime.maxRuntimeErrors,
    `Runtime errors ${telemetry.runtimeErrors} > gate maxRuntimeErrors ${gate.runtime.maxRuntimeErrors}`,
  );
  checkRuntime(
    'maxStartupMs',
    telemetry.startupMs,
    gate.runtime.maxStartupMs,
    `<= ${gate.runtime.maxStartupMs}`,
    telemetry.startupMs <= gate.runtime.maxStartupMs,
    `Startup time ${telemetry.startupMs}ms > gate maxStartupMs ${gate.runtime.maxStartupMs}ms`,
    { advisoryOnSw: true },
  );
  checkRuntime(
    'maxDrawCalls',
    telemetry.maxDrawCalls,
    gate.runtime.maxDrawCalls,
    `<= ${gate.runtime.maxDrawCalls}`,
    telemetry.maxDrawCalls <= gate.runtime.maxDrawCalls,
    `Max draw calls ${telemetry.maxDrawCalls} > gate maxDrawCalls ${gate.runtime.maxDrawCalls}`,
  );
  if (gate.runtime.maxFrameSpikeMs !== undefined) {
    const spikeVal = typeof telemetry.maxFrameSpikeMs === 'number' && Number.isFinite(telemetry.maxFrameSpikeMs)
      ? telemetry.maxFrameSpikeMs
      : null;
    checkRuntime(
      'maxFrameSpikeMs',
      spikeVal,
      gate.runtime.maxFrameSpikeMs,
      `<= ${gate.runtime.maxFrameSpikeMs}`,
      spikeVal !== null && spikeVal <= gate.runtime.maxFrameSpikeMs,
      spikeVal === null
        ? `Runtime maxFrameSpikeMs missing (gate requires <= ${gate.runtime.maxFrameSpikeMs}ms)`
        : `Max frame spike ${spikeVal}ms > gate maxFrameSpikeMs ${gate.runtime.maxFrameSpikeMs}ms`,
      { advisoryOnSw: true },
    );
  }
  if (gate.runtime.maxP99FrameMs !== undefined) {
    const p99Val = typeof telemetry.p99FrameMs === 'number' && Number.isFinite(telemetry.p99FrameMs)
      ? telemetry.p99FrameMs
      : null;
    checkRuntime(
      'maxP99FrameMs',
      p99Val,
      gate.runtime.maxP99FrameMs,
      `<= ${gate.runtime.maxP99FrameMs}`,
      p99Val !== null && p99Val <= gate.runtime.maxP99FrameMs,
      p99Val === null
        ? `Runtime p99FrameMs missing (gate requires <= ${gate.runtime.maxP99FrameMs}ms)`
        : `P99 frame time ${p99Val}ms > gate maxP99FrameMs ${gate.runtime.maxP99FrameMs}ms`,
      { advisoryOnSw: true },
    );
  }

  const replayByCp = new Map();
  if (replay?.checkpoints) {
    for (const cp of replay.checkpoints) {
      replayByCp.set(cp.id, cp);
    }
  }

  const decodedByCp = new Map();
  const checkpointResults = [];

  for (const cp of telemetry.checkpoints) {
    const cpFailures = [];
    const replaySpec = replayByCp.get(cp.id) ?? null;
    const assertSpec = replaySpec?.assert ?? { nonBlank: true, zeroErrors: true };
    const rois = cp.rois ?? replaySpec?.roiCheck ?? [];

    if ((assertSpec.zeroErrors ?? true) && cp.errors > 0) {
      cpFailures.push(`Checkpoint "${cp.id}" reported ${cp.errors} runtime error(s)`);
    }

    let analysis = null;
    let frameDiffRatio = null;

    if (framesDir) {
      const framePath = resolveContainedPath(framesDir, cp.frameFile, { mustExist: true });
      const img = decodePng(fs.readFileSync(framePath));
      decodedByCp.set(cp.id, img);

      const shouldPaletteCheck = Boolean(
        artBible && (replay ? assertSpec.paletteCheck === true : true),
      );
      analysis = analyzeFrameImage(img, {
        artBible: shouldPaletteCheck ? artBible : null,
        gate,
        rois,
      });

      if ((assertSpec.nonBlank ?? true) && !analysis.nonBlank) {
        cpFailures.push(
          `Checkpoint "${cp.id}" is blank (luma variance ${analysis.luminance.variance} < ${gate.visual.nonBlankMinVariance})`,
        );
      }

      if (analysis.palette) {
        const minCompliant = Math.max(
          gate.visual.paletteMinCompliantRatio,
          artBible.paletteGate?.minCompliantPixelRatio ?? 0,
        );
        const maxUnauth = Math.min(
          gate.visual.maxUnauthorizedChromaPct,
          artBible.paletteGate?.forbiddenUnauthorizedChromaMaxPct ?? 100,
        );
        if (analysis.palette.compliantPixelRatio < minCompliant) {
          cpFailures.push(
            `Checkpoint "${cp.id}" palette compliance ${(analysis.palette.compliantPixelRatio * 100).toFixed(2)}% < ${(minCompliant * 100).toFixed(2)}%`,
          );
        }
        if (analysis.palette.unauthorizedChromaPct > maxUnauth) {
          cpFailures.push(
            `Checkpoint "${cp.id}" unauthorized chroma ${analysis.palette.unauthorizedChromaPct.toFixed(2)}% > ${maxUnauth.toFixed(2)}%`,
          );
        }
        for (const acc of analysis.palette.accents) {
          if (!acc.ok) {
            cpFailures.push(
              `Checkpoint "${cp.id}" accent "${acc.id}" coverage ${acc.coveragePct.toFixed(2)}% > maxFrameCoveragePct ${acc.maxFrameCoveragePct}%`,
            );
          }
        }
      }

      if (analysis.rois) {
        for (const roi of analysis.rois) {
          if (!roi.ok) {
            cpFailures.push(
              `Checkpoint "${cp.id}" ROI "${roi.id}" contrast ${roi.effectiveContrast.toFixed(2)}:1 (internal ${roi.internalContrast.toFixed(2)}, fg ${roi.figureGroundContrast.toFixed(2)}) < ${gate.visual.roiMinContrastRatio}:1`,
            );
          }
        }
      }

      if (assertSpec.frameDiffFrom) {
        const prevImg = decodedByCp.get(assertSpec.frameDiffFrom);
        if (!prevImg) {
          cpFailures.push(
            `Checkpoint "${cp.id}" frameDiffFrom "${assertSpec.frameDiffFrom}" frame is not loaded`,
          );
        } else {
          frameDiffRatio = computeFrameDiffRatio(prevImg, img);
          const minDiff =
            assertSpec.minDiffRatio ?? gate.visual.timelineSwitchMinDiffRatio ?? 0.05;
          if (frameDiffRatio < minDiff) {
            cpFailures.push(
              `Checkpoint "${cp.id}" diff from "${assertSpec.frameDiffFrom}" is ${(frameDiffRatio * 100).toFixed(2)}% < required ${(minDiff * 100).toFixed(2)}%`,
            );
          }
        }
      }
    }

    for (const msg of cpFailures) failures.push(msg);
    checkpointResults.push({
      id: cp.id,
      frameFile: cp.frameFile,
      ok: cpFailures.length === 0,
      failures: cpFailures,
      analysis,
      ...(frameDiffRatio !== null ? { frameDiffRatio } : {}),
    });
  }

  return {
    schema: 'pilot2d://schemas/gate-result/v1',
    ok: failures.length === 0,
    gateName: gate.name,
    runtime: runtimeChecks,
    checkpoints: checkpointResults,
    advisories,
    failures,
  };
}
