export { runCli } from './cli.mjs';

export {
  ART_GEN_SPEC_SCHEMA_URI,
  ART_GEN_REPORT_SCHEMA_URI,
  ALLOWED_ART_GEN_MODES,
  ALLOWED_MODEL_PROFILES,
  ALLOWED_CONTROL_TYPES,
  ALLOWED_CUTOUT_BACKENDS,
  ALLOWED_ART_GEN_BACKENDS,
  ALLOWED_ART_GEN_VERDICTS,
  validateArtGenSpec,
  validateArtGenReport,
} from './schema/art-gen.mjs';

export {
  MASK_MAX_PIXELS,
  synthesizeNormalizedMask,
  enforceInpaintPixelLock,
} from './asset/mask-synth.mjs';

export {
  DEFAULT_COMFY_MODELS,
  computeSdxlWorkingResolution,
  buildComfyWorkflowGraph,
} from './asset/comfyui-workflow.mjs';

export {
  MAX_COMFY_IMAGE_BYTES,
  DEFAULT_COMFY_TIMEOUT_MS,
  assertSafeComfyEndpoint,
  createComfyClient,
} from './asset/comfyui-client.mjs';

export {
  SSH_KEEPALIVE_ARGS,
  DEFAULT_REMOTE_BUSY_PROCS,
  validateSshHost,
  validateBusyProcPattern,
  validateWindowsPath,
  validatePort,
  encodePowerShellUtf16LE,
  checkRemoteGpuBusy,
  openSshTunnel,
  remoteComfyStatus,
  remoteComfyUp,
  remoteComfyDown,
} from './asset/comfyui-remote.mjs';

export {
  composeCandidateContactSheet,
  runArtGen,
} from './asset/art-gen.mjs';

export {
  DEFAULT_WARMUP_FRAMES,
  resolveWarmupFrames,
  aggregateStartupMs,
  partitionReplaySessions,
  buildOverrideCfgContent,
  buildPreflightGdScript,
  parsePreflightDiagnostics,
  classifyGodotStderrErrors,
  mergeSessionTelemetry,
} from './drivers/godot4-common.mjs';

export {
  assertLocalGuiAllowed,
} from './drivers/godot4.mjs';

export {
  DEFAULT_REMOTE_WORK_ROOT,
  DEFAULT_REMOTE_GODOT_DIR,
  DEFAULT_EXCLUDED_SEGMENTS,
  ALLOWED_SYNC_MODES,
  ALLOWED_REMOTE_RENDERING_DRIVERS,
  DEFAULT_REMOTE_VERIFY_BUSY_PROCS,
  MAX_TAR_HEADERS,
  quoteWinArg,
  sanitizeProjectSlug,
  isSafeManagedRelPath,
  isAssetAffectingPath,
  scanLocalProjectForSync,
  computeDeltaSyncPlan,
  validatePulledArtifactEntries,
  buildTarBuffer,
  parseTarBuffer,
  parsePaxHeaders,
  buildRemoteProbePowerShell,
  buildRemoteVerifyPowerShell,
  probeRemoteGodot,
  verifyGodot4Remote,
} from './drivers/godot4-remote.mjs';

export {
  DEFAULT_VM_NAME,
  DEFAULT_VM_WORK_ROOT,
  DEFAULT_VM_GODOT_BIN,
  DEFAULT_VM_RENDERING_DRIVER,
  ALLOWED_VM_RENDERING_DRIVERS,
  ALLOWED_VM_BACKENDS,
  validateVmName,
  validateVmRenderingDriver,
  resolveVmRenderingDriver,
  validateVerifyBackend,
  buildLimaConfigYaml,
  buildLinuxVmRunnerPython,
  probeLinuxVmSummarySync,
  vmStatus,
  vmSetup,
  vmUp,
  vmDown,
  verifyGodot4LinuxVm,
} from './drivers/godot4-linux-vm.mjs';

export {
  EXPORT_REPORT_SCHEMA_URI,
  ALLOWED_EXPORT_TARGETS,
  ALLOWED_EXPORT_MODES,
  ALLOWED_ANDROID_FORMATS,
  ALLOWED_TARGET_STATUSES,
  ALLOWED_SIGN_MODES,
  ALLOWED_ARTIFACT_TYPES,
  ALLOWED_WEB_THEMES,
  ALLOWED_WEB_AUDIT_THEMES,
  containsHostPath,
  validateAppId,
  validateAppVersion,
  validateExportReport,
} from './schema/export.mjs';

export {
  WEB_SMOKE_REPORT_SCHEMA_URI,
  ALLOWED_WEB_SMOKE_MODES,
  validateWebSmokeReport,
} from './schema/web-smoke.mjs';

export {
  WEB_SMOKE_ACTIONS_SCHEMA_URI,
  ALLOWED_ACTION_TYPES,
  ALLOWED_COORD_MODES,
  ALLOWED_MOUSE_BUTTONS,
  ALLOWED_CLICK_TARGETS,
  SCREENSHOT_NAME_RE,
  INITIAL_BASELINE_NAME,
  DEFAULT_WAIT_AFTER_ACTION_MS,
  DEFAULT_MAX_TOTAL_ACTION_MS,
  MAX_ACTION_STEPS,
  MAX_PIXEL_COORD,
  validateActionRoi,
  validateWebSmokeActions,
} from './schema/web-smoke-actions.mjs';

export {
  DEFAULT_TEMPLATES_VERSION,
  DEFAULT_TEMPLATES_URL,
  ALLOWLISTED_TEMPLATES_HOSTS,
  REQUIRED_TEMPLATE_FILES,
  redactHomePath,
  parseGodotTemplateVersion,
  parseGodotMinorVersion,
  validateTemplatesUrl,
  resolveTemplatesDownloadUrl,
  resolveGodotDataDir,
  resolveExportTemplatesDir,
  resolveDebugKeystorePath,
  inspectZipEntriesSafe,
  probeExportToolchain,
  installExportTemplates,
} from './export/templates.mjs';

export {
  DEFAULT_INCLUDE_FILTER,
  DEFAULT_EXCLUDE_FILTER,
  DEFAULT_WEB_MAX_GZIP_MB,
  MAX_WEB_SHELL_BYTES,
  MAX_PCK_FILE_COUNT,
  MAX_PCK_PATH_LEN,
  assertHeadlessGodotArgs,
  parseExportTargets,
  escapeGodotIniString,
  validateExportSlug,
  snapshotUidFiles,
  cleanupNewUidFiles,
  buildBrandedWebShellHtml,
  inspectGodotPck,
  detectProjectMetadata,
  computeVersionCode,
  buildExportPresetsCfg,
  verifyWebArtifact,
  verifyMacosArtifact,
  verifyWindowsArtifact,
  verifyIosArtifact,
  verifyAndroidArtifact,
  exportGodot4Project,
} from './export/godot4-export.mjs';

export {
  escapeInlineScript,
  buildOpaqueOriginSandboxShimJs,
  injectSandboxShimIntoWebExport,
  bundleSingleHtml,
} from './export/single-html.mjs';

export {
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_SMOKE_SETTLE_MS,
  SMOKE_SCREENSHOT_FILE,
  SMOKE_REPORT_FILE,
  SANDBOX_HOST_ROUTE,
  assertSafeActionsFilePath,
  mapActionKeyToCdp,
  resolveClickCoordinates,
  computePngDiffRatio,
  findChromeBinary,
  probeChromeSummary,
  analyzeFrameLuminance,
  startStaticWebServer,
  runWebSmoke,
} from './export/web-smoke.mjs';

export {
  DE_AI_RULES_SCHEMA_URI,
  DE_AI_REPORT_SCHEMA_URI,
  MAX_CUSTOM_REGEX_LENGTH,
  BUILTIN_BANNED_TERMS_ZH,
  BUILTIN_BANNED_TERMS_EN,
  DEFAULT_SCAN_GLOBS,
  DEFAULT_IGNORE_GLOBS,
  DEFAULT_STRUCTURAL_RULES,
  isSafeRegexPattern,
  validateDeAiRules,
  validateDeAiReport,
} from './schema/de-ai.mjs';

export {
  matchGlob,
  extractJsonStringsWithLines,
  extractGdScriptStrings,
  extractTscnStrings,
  extractProjectGodotStrings,
  lintDeAi,
} from './lint/de-ai.mjs';

export {
  FONT_SUBSET_REPORT_SCHEMA_URI,
  validateFontSubsetReport,
} from './schema/font-subset.mjs';

export {
  getFontVenvDir,
  getFontVenvPythonPath,
  getPyftsubsetPath,
  inspectOpenTypeMetadata,
  extractProjectCodepoints,
  probeFontTools,
  setupFontToolsVenv,
  runFontSubset,
} from './asset/font-subset.mjs';

export {
  ANIM_REPORT_SCHEMA_URI,
  ANIM_RIG_SCHEMA_URI,
  ANIM_FRAME_DATA_SCHEMA_URI,
  ANIM_RIG_REPORT_SCHEMA_URI,
  ALLOWED_ANIM_INPUT_MODES,
  ALLOWED_ANIM_PIVOTS,
  ALLOWED_ANIM_MATTES,
  ALLOWED_ANIM_CLIP_ROLES,
  DEFAULT_MIN_FRAMES_BY_ROLE,
  ALLOWED_SMEAR_DIRECTIONS,
  validateAnimReport,
  validateAnimRig,
  validateAnimFrameData,
  validateAnimRigReport,
} from './schema/anim.mjs';

export {
  ANIM_MAX_FRAMES,
  ANIM_MAX_FRAME_DIM,
  ANIM_MAX_SHEET_DIM,
  ANIM_MAX_GRID_AXIS,
  naturalCompareNames,
  validateAnimSlug,
  validateAnimResRoot,
  formatSpriteFramesTres,
  formatMultiAnimSpriteFramesTres,
  buildSpriteAnimation,
  buildAnimRig,
} from './asset/anim.mjs';

export {
  SMEAR_MAX_DIM,
  computeAlphaCentroid,
  resolveSmearVector,
  synthesizeSmearImage,
  synthesizeInbetweenImage,
  synthesizeHitFlashImage,
  buildSmearArtifacts,
} from './asset/anim-smear.mjs';

export {
  APNG_MAX_FRAMES,
  APNG_MAX_DIM,
  APNG_MAX_DELAY_MS,
  encodeApng,
  composeBeforeAfterApng,
} from './imaging/apng.mjs';

export {
  composeFilmstrip,
  composeAllFilmstrips,
} from './visual/filmstrip.mjs';

export {
  REPLAY_SCHEMA,
  REPLAY_SCHEMA_V2,
  MAX_INPUT_TAPE_ENTRIES,
  MAX_INPUT_TAPE_TOKENS,
  MAX_FILMSTRIPS,
  validateReplay,
} from './schema/replay.mjs';

export {
  LEVEL_COLLISION_SCHEMA_URI,
  LEVEL_LINT_REPORT_SCHEMA_URI,
  LEVEL_MAX_SOLIDS,
  LEVEL_MAX_HAZARDS,
  LEVEL_MAX_OCCLUDERS,
  LEVEL_MAX_OCCLUDER_POINTS,
  LEVEL_MAX_GRID_CELLS,
  checkLevelComplexityLimits,
  validateLevelCollision,
  validateLevelLintReport,
} from './schema/level-collision.mjs';

export {
  lintLevelCollision,
  extractLevelFromTscn,
  runLevelLint,
} from './lint/level-lint.mjs';

export {
  LOADING_OVERLAY_SELECTOR,
  buildLoadingOverlayProbeExpression,
} from './export/web-smoke.mjs';

export {
  SHADER_AUDIT_REPORT_SCHEMA_URI,
  ALLOWED_SHADER_AUDIT_MODES,
  ALLOWED_SHADER_FINDING_SEVERITIES,
  validateShaderAuditReport,
} from './schema/shader-audit.mjs';

export {
  SHADER_MAX_FILES,
  SHADER_MAX_FILE_BYTES,
  DEFAULT_MAX_SCREEN_TEXTURE_PASSES,
  DEFAULT_MAX_TEXTURE_TAPS,
  tokenizeGdShader,
  auditShaderSource,
  runShaderAudit,
} from './lint/shader-audit.mjs';

export {
  AUDIO_SFX_REPORT_SCHEMA_URI,
  ALLOWED_EARSHOT_SOURCES,
  validateAudioSfxReport,
} from './schema/audio-sfx.mjs';

export {
  AUDIO_SFX_REPORT_FILE,
  EARSHOT_VENV_DISPLAY_LOCATION,
  EARSHOT_INSTALL_CMD,
  MAX_SFX_PROMPT_LENGTH,
  MIN_SFX_COUNT,
  MAX_SFX_COUNT,
  getEarshotVenvDir,
  getEarshotVenvBinPath,
  resolveEarshotBinary,
  probeEarshot,
  validateSfxPrompt,
  runAudioSfx,
} from './asset/audio-sfx.mjs';

export {
  AUDIO_VERIFY_REPORT_SCHEMA_URI,
  ALLOWED_AUDIO_VERIFY_MODES,
  validateAudioVerifyReport,
} from './schema/audio-verify.mjs';

export {
  AUDIO_MAX_FILE_BYTES,
  AUDIO_MAX_DIR_FILES,
  FFT_SIZE,
  DEFAULT_AUDIO_VERIFY_THRESHOLDS,
  parseFrequencyBand,
  decodeWavBuffer,
  computeLoopCheckMetrics,
  fftRadix2,
  computeSpectralMetrics,
  parseEbur128Output,
  runAudioVerify,
} from './audio/verify.mjs';

export {
  SIM_FUZZ_REPORT_SCHEMA_URI,
  validateSimFuzzReport,
} from './schema/sim-fuzz.mjs';

export {
  SIM_FUZZ_MAX_RUNS,
  SIM_FUZZ_MAX_CONCURRENCY,
  DEFAULT_SIM_FUZZ_TIMEOUT_MS,
  assertHeadlessSimFuzzArgs,
  parseRequireOutcomeSpec,
  validateFuzzScriptPath,
  runSimFuzz,
} from './drivers/sim-fuzz.mjs';

export {
  WEB_PERF_REPORT_SCHEMA_URI,
  ALLOWED_WEB_PERF_MODES,
  validateWebPerfReport,
} from './schema/web-perf.mjs';

export {
  DEFAULT_PERF_DURATION_MS,
  DEFAULT_PERF_WARMUP_MS,
  DEFAULT_PERF_TIMEOUT_MS,
  DEFAULT_MAX_HEAP_SLOPE_MB_PER_MIN,
  DEFAULT_MAX_P99_FRAME_MS,
  PERF_REPORT_FILE,
  parseMetricBudgetSpec,
  computeHeapSlopeMbPerMin,
  summarizeFrameDeltas,
  sanitizeCustomPerfSnapshot,
  runWebPerf,
} from './export/web-perf.mjs';

export {
  PORTRAIT_LOCK_REPORT_SCHEMA_URI,
  ALLOWED_PORTRAIT_LOCK_MODES,
  validatePortraitLockReport,
} from './schema/portrait-lock.mjs';

export {
  PORTRAIT_LOCK_MAX_VARIANTS,
  PORTRAIT_LOCK_MAX_DIM,
  PORTRAIT_LOCK_REPORT_FILE,
  PORTRAIT_LOCK_ZOOM_FILE,
  parseCanvasSpec,
  computeOpaqueBbox,
  parseFaceRoi,
  estimateAutoFaceRoi,
  runPortraitLock,
} from './asset/portrait-lock.mjs';

export {
  AESTHETIC_AUDIT_REPORT_SCHEMA_URI,
  ALLOWED_AESTHETIC_CODES,
  validateAestheticAuditReport,
} from './schema/aesthetic-audit.mjs';

export {
  AESTHETIC_MAX_FILES,
  AESTHETIC_MAX_DIM,
  AESTHETIC_REPORT_FILE,
  AESTHETIC_ZOOM_FILE,
  runAestheticAudit,
} from './lint/aesthetic-audit.mjs';

export {
  parseKeyColorOption,
  prepAsset,
} from './asset/prep.mjs';

export {
  normalizeKeyColorHex,
  computeKeyColorDistance,
  countSemiTransparentEdgePixels,
  measureResidualHaloPct,
} from './imaging/matte.mjs';

export {
  SHEET_INGEST_REPORT_SCHEMA_URI,
  ALLOWED_SHEET_MODES,
  ALLOWED_SHEET_EXTENSIONS,
  ALLOWED_SHEET_MATTES,
  ALLOWED_SHEET_ANCHORS,
  ALLOWED_DECODE_BACKENDS,
  validateSheetIngestReport,
} from './schema/sheet-ingest.mjs';

export {
  SHEET_MAX_AXIS,
  SHEET_MAX_CELLS,
  SHEET_MAX_DIM,
  SHEET_MAX_CELL_DIM,
  SHEET_INGEST_REPORT_FILE,
  PARTS_MANIFEST_FILE,
  PARTS_CONTACT_SHEET_FILE,
  PARTS_RIG_PREVIEW_FILE,
  parseSheetGridSpec,
  parseSliceFramesSpec,
  decodeSheetImage,
  inferPartPivotNorm,
  ingestSpriteSheet,
} from './asset/sheet-ingest.mjs';

export {
  MOTION_AUDIT_REPORT_SCHEMA_URI,
  ALLOWED_MOTION_AUDIT_CODES,
  validateMotionAuditReport,
} from './schema/motion-audit.mjs';

export {
  MOTION_MIN_FRAMES,
  MOTION_MAX_FRAMES,
  MOTION_MAX_FRAME_DIM,
  MOTION_FILMSTRIP_FILE,
  MOTION_SHOWCASE_FILE,
  MOTION_REPORT_FILE,
  runMotionAudit,
} from './lint/motion-audit.mjs';

export {
  NORMAL_MAP_MIN_Z,
  DEFAULT_NORMAL_VOLUME,
  DEFAULT_NORMAL_DETAIL,
  DEFAULT_NORMAL_STRENGTH,
  DEFAULT_NORMAL_BEVEL_PX,
  euclideanDistanceInside,
  analyzeNormalMap,
  generateVolumeNormalMap,
  generateNormalMap,
} from './imaging/normal-map.mjs';

export {
  NORMAL_MAP_REPORT_SCHEMA_URI,
  validateNormalMapReport,
} from './schema/normal-map.mjs';

export {
  NORMAL_MAP_REPORT_FILE,
  NORMAL_MAP_MAX_BATCH_FILES,
  assertNoSymlinkPathChain,
  readJsonNoSymlinkSafe,
  runAssetNormalMap,
} from './asset/normal-map.mjs';
