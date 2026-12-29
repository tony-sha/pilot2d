import { Pilot2DError, findPrototypePollutionKey } from '../security/safe-io.mjs';
import { ALLOWED_INPAINT_STRATEGIES } from '../schema/art-gen.mjs';

export const DEFAULT_COMFY_MODELS = Object.freeze({
  checkpoint: 'sd_xl_base_1.0.safetensors',
  ipAdapterModel: 'ip-adapter-plus_sdxl_vit-h.safetensors',
  clipVisionModel: 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors',
  controlNet: Object.freeze({
    canny: 'diffusers_xl_canny_mid.safetensors',
    depth: 'diffusers_xl_depth_mid.safetensors',
    lineart: 'controlnet-lineart-sdxl-1.0.safetensors',
  }),
  cutout: Object.freeze({
    rmbg: 'RMBG-2.0',
    birefnet: 'BiRefNet',
  }),
});

/**
 * Map target resolution onto an 8GB-VRAM-safe SDXL aspect bucket (~1M pixels, multiples of 64)
 * before final Lanczos ImageScale to exact target dimensions.
 */
export function computeSdxlWorkingResolution(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64) {
    throw new Pilot2DError(`Invalid target resolution ${width}x${height}`, 2, 'INVALID_DIMENSIONS');
  }
  const targetArea = 1024 * 1024;
  const aspect = width / height;
  const round64 = (n) => Math.max(512, Math.min(2048, Math.round(n / 64) * 64));
  const workWidth = round64(Math.sqrt(targetArea * aspect));
  const workHeight = round64(Math.sqrt(targetArea / aspect));
  return { width: workWidth, height: workHeight };
}

function escapeRegExp(str) {
  return str.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function substituteJsonValues(node, tokenMap, tokenRe) {
  if (typeof node === 'string') {
    if (Object.hasOwn(tokenMap, node)) {
      return tokenMap[node];
    }
    return node.replace(tokenRe, (match) => String(tokenMap[match]));
  }
  if (Array.isArray(node)) {
    return node.map((item) => substituteJsonValues(item, tokenMap, tokenRe));
  }
  if (node !== null && typeof node === 'object') {
    const out = {};
    for (const key of Object.keys(node)) {
      out[key] = substituteJsonValues(node[key], tokenMap, tokenRe);
    }
    return out;
  }
  return node;
}

/**
 * Pure-data ComfyUI `/prompt` API graph builder (zero string interpolation).
 * Supports `style-txt2img`, `inpaint-variant`, and `portrait-cutout` under
 * `sdxl-ipadapter` / `sdxl-base` / `custom`, plus safe parsed-JSON workflow overrides.
 */
export function buildComfyWorkflowGraph(spec, uploadedNames = {}, candidateSeed = 0, options = {}) {
  const seed = Number.isInteger(candidateSeed) ? candidateSeed : (spec.seed ?? 0);
  const { width, height } = spec.resolution;
  const negativePrompt = spec.negativePrompt ?? '';
  const steps = spec.steps ?? 28;
  const cfg = spec.cfg ?? 6.5;
  const modelProfile = spec.modelProfile ?? 'sdxl-ipadapter';
  const checkpoint = spec.checkpoint ?? DEFAULT_COMFY_MODELS.checkpoint;
  const ipAdapterModel = spec.ipAdapterModel ?? DEFAULT_COMFY_MODELS.ipAdapterModel;
  const clipVisionModel = spec.clipVisionModel ?? DEFAULT_COMFY_MODELS.clipVisionModel;

  if (options.workflowOverride !== undefined) {
    const override = options.workflowOverride;
    if (override === null || typeof override !== 'object' || Array.isArray(override)) {
      throw new Pilot2DError('workflowOverride must be a parsed JSON object', 2, 'INVALID_WORKFLOW');
    }
    const polluted = findPrototypePollutionKey(override);
    if (polluted) {
      throw new Pilot2DError(
        `Forbidden prototype-pollution key "${polluted.key}" in workflow override at ${polluted.path}`,
        1,
        'PROTOTYPE_POLLUTION',
      );
    }
    const tokenMap = {
      __PILOT2D_SEED__: seed,
      __PILOT2D_PROMPT__: spec.prompt,
      __PILOT2D_NEGATIVE__: negativePrompt,
      __PILOT2D_WIDTH__: width,
      __PILOT2D_HEIGHT__: height,
      __PILOT2D_BASE_IMAGE__: uploadedNames.baseImage ?? '',
      __PILOT2D_MASK_IMAGE__: uploadedNames.maskImage ?? '',
      __PILOT2D_STYLE_REF__: uploadedNames.styleRef ?? uploadedNames.characterRef ?? '',
    };
    const tokenRe = new RegExp(
      Object.keys(tokenMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'),
      'g',
    );
    return substituteJsonValues(override, tokenMap, tokenRe);
  }

  const graph = {};
  let nextId = 1;
  const addNode = (classType, inputs) => {
    const id = String(nextId);
    nextId += 1;
    graph[id] = { class_type: classType, inputs };
    return id;
  };

  const workRes = computeSdxlWorkingResolution(width, height);

  // Base SDXL checkpoint & prompts
  const ckptId = addNode('CheckpointLoaderSimple', { ckpt_name: checkpoint });
  let modelRef = [ckptId, 0];
  const clipRef = [ckptId, 1];
  const vaeRef = [ckptId, 2];

  const posId = addNode('CLIPTextEncode', { text: spec.prompt, clip: clipRef });
  const negId = addNode('CLIPTextEncode', { text: negativePrompt, clip: clipRef });
  let posRef = [posId, 0];
  let negRef = [negId, 0];

  // Optional IP-Adapter style / character reference
  const styleRefName = uploadedNames.styleRef ?? (spec.mode === 'portrait-cutout' ? uploadedNames.characterRef : undefined);
  if (modelProfile === 'sdxl-ipadapter' && styleRefName) {
    const clipVisionId = addNode('CLIPVisionLoader', { clip_name: clipVisionModel });
    const ipLoaderId = addNode('IPAdapterModelLoader', { ipadapter_file: ipAdapterModel });
    const refImgId = addNode('LoadImage', { image: styleRefName });
    const ipApplyId = addNode('IPAdapterAdvanced', {
      model: modelRef,
      ipadapter: [ipLoaderId, 0],
      image: [refImgId, 0],
      clip_vision: [clipVisionId, 0],
      weight: spec.styleWeight ?? 0.7,
      weight_type: spec.mode === 'portrait-cutout' ? 'linear' : 'style transfer',
      combine_embeds: 'concat',
      start_at: 0.0,
      end_at: 1.0,
      embeds_scaling: 'V only',
    });
    modelRef = [ipApplyId, 0];
  }

  // Optional ControlNet guide (supported in style-txt2img and portrait-cutout)
  if (uploadedNames.controlGuide && spec.controlGuide) {
    const cnetModel = spec.controlNetModel ?? DEFAULT_COMFY_MODELS.controlNet[spec.controlGuide.type];
    const cnetLoaderId = addNode('ControlNetLoader', { control_net_name: cnetModel });
    const cnetImgId = addNode('LoadImage', { image: uploadedNames.controlGuide });
    const cnetApplyId = addNode('ControlNetApplyAdvanced', {
      positive: posRef,
      negative: negRef,
      control_net: [cnetLoaderId, 0],
      image: [cnetImgId, 0],
      strength: spec.controlGuide.strength ?? 0.75,
      start_percent: 0.0,
      end_percent: 1.0,
    });
    posRef = [cnetApplyId, 0];
    negRef = [cnetApplyId, 1];
  }

  let latentRef;
  let defaultDenoise = 1.0;

  if (spec.mode === 'inpaint-variant') {
    const inpaintStrategy = options.inpaintStrategy ?? spec.inpaintStrategy ?? 'latent-noise-mask';
    if (!ALLOWED_INPAINT_STRATEGIES.includes(inpaintStrategy)) {
      throw new Pilot2DError(
        `Invalid inpaintStrategy "${inpaintStrategy}". Expected one of: ${ALLOWED_INPAINT_STRATEGIES.join(', ')}`,
        2,
        'USAGE_ERROR',
      );
    }
    const baseName = uploadedNames.baseImage ?? spec.baseImage;
    const maskName = uploadedNames.maskImage ?? spec.maskImage;
    if (!baseName || !maskName) {
      throw new Pilot2DError(
        'inpaint-variant workflow requires uploaded baseImage and maskImage names',
        2,
        'MISSING_INPAINT_INPUTS',
      );
    }
    const baseImgId = addNode('LoadImage', { image: baseName });
    const maskImgId = addNode('LoadImage', { image: maskName });
    const baseScaledId = addNode('ImageScale', {
      image: [baseImgId, 0],
      upscale_method: 'lanczos',
      width: workRes.width,
      height: workRes.height,
      crop: 'disabled',
    });
    const maskScaledId = addNode('ImageScale', {
      image: [maskImgId, 0],
      upscale_method: 'lanczos',
      width: workRes.width,
      height: workRes.height,
      crop: 'disabled',
    });
    const toMaskId = addNode('ImageToMask', {
      image: [maskScaledId, 0],
      channel: 'red',
    });
    if (inpaintStrategy === 'vae-encode-inpaint') {
      const encodeInpaintId = addNode('VAEEncodeForInpaint', {
        pixels: [baseScaledId, 0],
        vae: vaeRef,
        mask: [toMaskId, 0],
        grow_mask_by: 6,
      });
      latentRef = [encodeInpaintId, 0];
    } else {
      const vaeEncodeId = addNode('VAEEncode', {
        pixels: [baseScaledId, 0],
        vae: vaeRef,
      });
      const noiseMaskId = addNode('SetLatentNoiseMask', {
        samples: [vaeEncodeId, 0],
        mask: [toMaskId, 0],
      });
      latentRef = [noiseMaskId, 0];
    }
    defaultDenoise = 0.75;
  } else {
    const latentId = addNode('EmptyLatentImage', {
      width: workRes.width,
      height: workRes.height,
      batch_size: 1,
    });
    latentRef = [latentId, 0];
  }

  const samplerId = addNode('KSampler', {
    model: modelRef,
    positive: posRef,
    negative: negRef,
    latent_image: latentRef,
    seed,
    steps,
    cfg,
    sampler_name: 'dpmpp_2m',
    scheduler: 'karras',
    denoise: spec.denoise ?? defaultDenoise,
  });

  const decodeId = addNode('VAEDecode', {
    samples: [samplerId, 0],
    vae: vaeRef,
  });

  let finalImgRef = [decodeId, 0];
  const scaleOutId = addNode('ImageScale', {
    image: finalImgRef,
    upscale_method: 'lanczos',
    width,
    height,
    crop: 'disabled',
  });
  finalImgRef = [scaleOutId, 0];

  if (spec.mode === 'portrait-cutout') {
    const cutoutBackend = spec.cutoutBackend ?? 'rmbg';
    if (cutoutBackend === 'rmbg') {
      const rmbgId = addNode('RMBG', {
        image: finalImgRef,
        model: DEFAULT_COMFY_MODELS.cutout.rmbg,
        sensitivity: 1.0,
        process_res: 1024,
        mask_blur: 0,
        mask_offset: 0,
        invert_output: false,
        refine_foreground: false,
        unload_model: false,
        background: 'Alpha',
        background_color: '#222222',
      });
      finalImgRef = [rmbgId, 0];
    } else if (cutoutBackend === 'birefnet') {
      const birefId = addNode('BiRefNet', {
        image: finalImgRef,
        model: DEFAULT_COMFY_MODELS.cutout.birefnet,
      });
      finalImgRef = [birefId, 0];
    }
  }

  addNode('SaveImage', {
    images: finalImgRef,
    filename_prefix: spec.assetId,
  });

  return graph;
}
