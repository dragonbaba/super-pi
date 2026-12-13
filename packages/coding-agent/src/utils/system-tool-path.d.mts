export function searchScopeRoots(scope: { workspace: string; directories?: readonly string[] }): string[] | null;
export function systemToolPath(binaryName: string, roots?: readonly string[], installedOnly?: boolean): string | undefined;
export function toolCandidate(location: string, roots?: readonly string[]): string | undefined;
