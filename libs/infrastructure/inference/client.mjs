/**
 * Backwards-compatible re-export: the bundled MLX client is now the
 * BundledMlxProvider implementation of the InferenceProvider interface.
 */
export { BundledMlxProvider as LocalInferenceClient, BundledMlxProvider, BUNDLED_MLX_MODELS, DEFAULT_BUNDLED_MODEL } from './bundled-mlx.mjs'
