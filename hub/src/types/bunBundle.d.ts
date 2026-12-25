declare module 'bun:bundle' {
    interface Registry {
        features: 'HAPI_RUNNER_ONLY';
    }

    export function feature(name: Registry['features']): boolean;
}
