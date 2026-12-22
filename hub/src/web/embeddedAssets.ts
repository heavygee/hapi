import { feature } from 'bun:bundle'
import type { EmbeddedWebAsset } from './embeddedAssets.generated';

let embeddedAssetMap: Map<string, EmbeddedWebAsset> | null = null;

export type { EmbeddedWebAsset };

export async function loadEmbeddedAssetMap(): Promise<Map<string, EmbeddedWebAsset>> {
    if (embeddedAssetMap) {
        return embeddedAssetMap;
    }

    // Runner compiles pass --feature=HAPI_RUNNER_ONLY so this import is DCE'd.
    // `feature()` must stay in an if/ternary or Bun will not dead-code-eliminate.
    if (feature('HAPI_RUNNER_ONLY')) {
        embeddedAssetMap = new Map();
        return embeddedAssetMap;
    }

    const { embeddedAssets } = await import('./embeddedAssets.generated');
    embeddedAssetMap = new Map(embeddedAssets.map((asset) => [asset.path, asset]));
    return embeddedAssetMap;
}
