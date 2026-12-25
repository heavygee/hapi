import { feature } from 'bun:bundle'
import type { EmbeddedWebAsset } from './embeddedAssets.generated';

let embeddedAssetMap: Map<string, EmbeddedWebAsset> | null = null;

export type { EmbeddedWebAsset };

export async function loadEmbeddedAssetMap(): Promise<Map<string, EmbeddedWebAsset>> {
    if (embeddedAssetMap) {
        return embeddedAssetMap;
    }

    // Runner compiles pass --feature=HAPI_RUNNER_ONLY so this import is DCE'd.
    // The dynamic import MUST live on the eliminated branch: Bun does not drop
    // a follow-on import after an early return from the feature() if.
    if (feature('HAPI_RUNNER_ONLY')) {
        embeddedAssetMap = new Map();
        return embeddedAssetMap;
    } else {
        const { embeddedAssets } = await import('./embeddedAssets.generated');
        embeddedAssetMap = new Map(embeddedAssets.map((asset) => [asset.path, asset]));
        return embeddedAssetMap;
    }
}
