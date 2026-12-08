import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';
import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType } from 'apify-client';

import {
    ApifyBuilder,
    assertEnvVarsMatchDefaultVersion,
    LOCAL_SOURCE_VERSION_NUMBER,
    resolveDefaultVersion,
    runAndSummarizeBuilds,
} from './build.js';
import { loadDockerIgnore } from './dockerignore.js';
import { logger } from './logger.js';
import { isPathWithinScope } from './path-utils.js';
import type { ActorConfig, BuildData, DryRunPlan } from './types.js';
import type { SourceFile } from './utils.js';
import { getGitignoredPaths, isOutsideDir, listRepoFilePaths, readSourceFile } from './utils.js';
import type { RelativeDir } from './utils/path/repo-relative.js';

// JUST IN CASE. File patterns that commonly hold credentials — never ship these into a build, regardless
// of sourceType or of whether the repo's .gitignore happens to list them. Everything else that should be
// excluded (build output, local overrides, project-specific secret files, ...) is expected to already be
// in the repo's .gitignore — see collectNonIgnoredFiles.
const SKIP_FILE_PATTERNS = [/^\.env(\..+)?$/, /\.pem$/, /\.key$/, /\.pfx$/, /\.p12$/];
const isSecretFile = (fileName: string): boolean => SKIP_FILE_PATTERNS.some((pattern) => pattern.test(fileName));

/**
 * On a Git build the platform sets the ACTOR_PATH_IN_DOCKER_CONTEXT build arg to the Actor's folder relative to
 * the Docker context (e.g. `actors/foo`), and shared monorepo Dockerfiles rely on it. The flattened tarball has
 * .actor/ at its root, so the platform computes an empty path; pass the real one as a build env var instead.
 */
export const monorepoBuildEnvVars = (actorConfig: ActorConfig): Record<string, string> => {
    if (actorConfig.folder.contains(actorConfig.dockerContextDir)) return {};
    const actorPath = path.relative(
        path.resolve(actorConfig.dockerContextDir.path),
        path.resolve(actorConfig.folder.path),
    );
    return { ACTOR_PATH_IN_DOCKER_CONTEXT: actorPath.split(path.sep).join('/') };
};

export const collectSourceFiles = async (actorConfig: ActorConfig): Promise<SourceFile[]> => {
    const repoRoot = process.cwd();
    const absActorDir = path.resolve(actorConfig.folder.path);

    // Config loading has already resolved dockerContextDir. Keep the raw actor.json contents
    // for rewriting its path fields if this actor needs a flattened build context.
    const actorJson = JSON.parse(await fs.readFile(actorConfig.actorJson.file.path, 'utf8')) as Record<string, unknown>;
    const isMonorepoActor = !actorConfig.folder.contains(actorConfig.dockerContextDir);

    const sourceRoot = isMonorepoActor ? actorConfig.dockerContextDir : actorConfig.folder;
    const sourceRootAbs = path.resolve(sourceRoot.path);
    const keptFilePaths = await collectNonIgnoredFiles(sourceRoot, repoRoot);

    if (!isMonorepoActor) {
        return Promise.all(keptFilePaths.map(async (filePath) => readSourceFile(filePath, sourceRootAbs)));
    }

    const { tempDir, filePaths } = await flattenMonorepoContext(
        actorConfig.actorFullName,
        absActorDir,
        sourceRootAbs,
        actorJson,
        keptFilePaths,
    );
    try {
        return await Promise.all(filePaths.map(async (filePath) => readSourceFile(filePath, tempDir)));
    } finally {
        // Only the flattened copy is temporary — never delete the actor's own directory.
        await fs.rm(tempDir, { recursive: true, force: true });
    }
};

// Candidates come from `git ls-files` (tracked + untracked, gitignored included) rather than a
// manual directory walk — nested .gitignore files, `.git/info/exclude`, and global excludes are
// all honored since this delegates to git itself instead of re-implementing gitignore matching,
// and .git/ is never walked because git never lists its own internals here. `.dockerignore` at
// `dockerContextDir` (the Docker build context) is honored the same way, since those files would
// never reach a real Docker build either. `.actor/` (the Actor specification folder) is always kept
// regardless of .gitignore/.dockerignore, matching Apify CLI's own behavior. Files matching the
// hardcoded secret-pattern backstop (keys, certs, .env variants) are dropped unconditionally,
// .actor/ included, since those should never ship regardless of what the ignore files say.
export const collectNonIgnoredFiles = async (dockerContextDir: RelativeDir, repoRoot: string): Promise<string[]> => {
    const relativePaths = await listRepoFilePaths(repoRoot, path.resolve(repoRoot, dockerContextDir.path));
    const ignoredPaths = await getGitignoredPaths(relativePaths, repoRoot);
    const isDockerIgnored = loadDockerIgnore(dockerContextDir);

    return relativePaths
        .filter((relPath) => {
            if (isSecretFile(path.basename(relPath))) return false;
            const isUnderActorDir = relPath.split('/').includes('.actor');
            if (isUnderActorDir) return true;
            if (ignoredPaths.has(relPath)) return false;
            return !isDockerIgnored(relPath);
        })
        .map((relPath) => path.join(repoRoot, relPath));
};

// SOURCE_FILES always treats the collected root as the actor root, so we cannot simply
// collect the actor directory of a monorepo actor — the platform would reject any path
// escaping it. Fix: create a temporary "flattened" directory where:
//   - the Docker context's non-ignored files (repo root) are copied to the temp dir root
//   - the actor's own .actor/ directory (already present within those same non-ignored files)
//     is overlaid at the temp dir root instead of its original nested position
//   - actor.json path fields are rewritten to be relative to the new location
//
// Result: the collected root IS the Docker context, .actor/ is at that root, and
// all relative paths (dockerfile, dockerContextDir, changelog) are exactly one
// level up ("..") instead of three ("../../..").
export const flattenMonorepoContext = async (
    actorName: string,
    absActorDir: string,
    contextAbsDir: string,
    actorJson: Record<string, unknown>,
    keptContextFiles: string[],
): Promise<{ tempDir: string; filePaths: string[] }> => {
    logger.info(`[${actorName}]: monorepo actor detected — flattening from Docker context`);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `apify-build-${actorName.replace('/', '_')}-`));
    const filePaths: string[] = [];

    // Step 1: copy only the files that survived gitignore/secret filtering, preserving their
    // position relative to the Docker context root.
    await Promise.all(
        keptContextFiles.map(async (absFilePath) => {
            const relPath = path.relative(contextAbsDir, absFilePath);
            const destPath = path.join(tempDir, relPath);
            await fs.mkdir(path.dirname(destPath), { recursive: true });
            await fs.copyFile(absFilePath, destPath);
            filePaths.push(destPath);
        }),
    );

    // Step 2: overlay the actor's own .actor/ directory at the temp dir root. Its files are already
    // present in keptContextFiles (collectNonIgnoredFiles keeps .actor/ paths unconditionally — see
    // step 1 above) — pick out this actor's own subset (ignoring any sibling actors' .actor/ folders
    // that might also appear in the broader context) and hoist each to its position relative to
    // .actor/ itself, so it lands under tempDir/.actor/ instead of its original nested location.
    const actorMetaDir = path.join(absActorDir, '.actor');
    const keptActorFiles = keptContextFiles.filter((absFilePath) => isPathWithinScope(absFilePath, actorMetaDir));
    await Promise.all(
        keptActorFiles.map(async (absFilePath) => {
            const relPath = path.relative(actorMetaDir, absFilePath);
            const destPath = path.join(tempDir, '.actor', relPath);
            await fs.mkdir(path.dirname(destPath), { recursive: true });
            await fs.copyFile(absFilePath, destPath);
            filePaths.push(destPath);
        }),
    );

    // Step 3: rewrite actor.json path fields so they resolve correctly from the new location.
    // This overwrites the actor.json already copied in step 2 in place, so its path is already
    // accounted for in filePaths — no need to add it again.
    await rewriteActorJsonPaths(absActorDir, contextAbsDir, tempDir, actorJson);

    return { tempDir, filePaths };
};

// Rewrites actor.json path fields so they resolve correctly from the new .actor/ location
// (one level below the root) instead of the original three-levels-deep location.
//
// Algorithm for each path field:
//   1. Resolve the original value to an absolute path on disk.
//   2. Compute its position relative to the Docker context root (e.g. repo root).
//      That relative position is exactly where the file landed inside tempDir,
//      because we copied contextAbsDir → tempDir in flattenMonorepoContext's step 1.
//   3. Build the new path from newActorDir to that file in tempDir.
//
// Local paths (e.g. "./dataset_schema.json") point inside .actor/ and are left
// unchanged — .actor/ was copied intact so those paths still resolve correctly.
export const rewriteActorJsonPaths = async (
    absActorDir: string,
    contextAbsDir: string,
    tempDir: string,
    actorJson: Record<string, unknown>,
): Promise<void> => {
    const originalActorDir = path.join(absActorDir, '.actor');
    const newActorDir = path.join(tempDir, '.actor');
    const pathFields = ['dockerfile', 'dockerContextDir', 'changelog', 'readme'] as const;
    const rewritten = { ...actorJson };
    for (const field of pathFields) {
        const value = rewritten[field];
        if (typeof value !== 'string') continue;

        const absPath = path.resolve(originalActorDir, value);

        // Skip paths that stay inside .actor/ — they don't need rewriting.
        if (!isOutsideDir(absPath, originalActorDir)) continue;

        // Where does this file live inside the Docker context? That's also where
        // it lives inside tempDir after the copy in flattenMonorepoContext's step 1.
        const relativeToContext = path.relative(contextAbsDir, absPath);
        const newAbsPath = path.join(tempDir, relativeToContext);
        rewritten[field] = path.relative(newActorDir, newAbsPath);
    }
    await fs.writeFile(path.join(newActorDir, 'actor.json'), JSON.stringify(rewritten, null, 4));
};

type LocalBuildPlan = {
    actorFullName: string;
    versionNumber: string;
    folder: string;
    fileCount: number;
    zipSizeBytes: number;
};

export const runBuildsFromLocal = async ({
    actorConfigs,
    dryRun,
    requireEnvVarsInSync = false,
}: {
    actorConfigs: ActorConfig[];
    dryRun: boolean;
    // See assertEnvVarsMatchDefaultVersion
    requireEnvVarsInSync?: boolean;
}): Promise<BuildData[] | DryRunPlan<LocalBuildPlan>> => {
    // Read-only preparation shared with the real build, so a dry run fails on a missing token, an unknown
    // Actor or unreadable sources just like the build would
    const preparedBuilds = await Promise.all(
        actorConfigs.map(async (actorConfig) => {
            const actorInfo = await ApifyBuilder.fromActorConfig(actorConfig).getActorInfo();
            if (requireEnvVarsInSync) {
                const { defaultVersion } = resolveDefaultVersion(actorConfig.actorFullName, actorInfo);
                assertEnvVarsMatchDefaultVersion(
                    actorConfig.actorFullName,
                    actorInfo,
                    defaultVersion,
                    LOCAL_SOURCE_VERSION_NUMBER,
                );
            }
            // Zipped and uploaded like `apify push` does, since inline SOURCE_FILES are capped at ~9 MB.
            const zip = new AdmZip();
            const sourceFiles = await collectSourceFiles(actorConfig);
            for (const { name, content } of sourceFiles) {
                zip.addFile(name, content);
            }
            return { actorConfig, actorInfo, fileCount: sourceFiles.length, zipBuffer: zip.toBuffer() };
        }),
    );

    if (dryRun) {
        logger.info('[DRY RUN] Would build from local source:');
        for (const { actorConfig, fileCount, zipBuffer } of preparedBuilds) {
            logger.info(
                `  ${actorConfig.actorFullName} (${actorConfig.folder}): ${fileCount} files, ${zipBuffer.length} bytes zipped`,
            );
        }
        return {
            dryRun: true,
            builds: preparedBuilds.map(({ actorConfig, fileCount, zipBuffer }) => ({
                actorFullName: actorConfig.actorFullName,
                versionNumber: LOCAL_SOURCE_VERSION_NUMBER,
                folder: actorConfig.folder.path,
                fileCount,
                zipSizeBytes: zipBuffer.length,
            })),
        };
    }

    const preparedByActorFullName = new Map(
        preparedBuilds.map((prepared) => [prepared.actorConfig.actorFullName, prepared]),
    );

    return runAndSummarizeBuilds(actorConfigs, 'LOCAL BUILDS', async (actorConfig, builder) => {
        const { actorInfo, zipBuffer } = preparedByActorFullName.get(actorConfig.actorFullName)!;
        const actorVersion: ApifyClientTypes.ActorVersion = {
            versionNumber: LOCAL_SOURCE_VERSION_NUMBER,
            tarballUrl: await builder.uploadSourceZip(LOCAL_SOURCE_VERSION_NUMBER, zipBuffer),
            sourceType: ActorSourceType.Tarball,
        };
        const buildEnvVars = monorepoBuildEnvVars(actorConfig);
        if (Object.keys(buildEnvVars).length) actorVersion.applyEnvVarsToBuild = true;
        return builder.createVersionAndBuild(LOCAL_SOURCE_VERSION_NUMBER, actorVersion, false, actorInfo, buildEnvVars);
    });
};
