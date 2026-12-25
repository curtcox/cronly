/**
 * The `docs_search` MCP tool (devicebasedauth.org todo/interactive_docs.md DX10; task ^docs-second),
 * answered by the vendored docs kit's docs-mcp.js from the search index the docs build publishes
 * (/docs/search-index*.json), read through the assets binding: free, like the files themselves,
 * and ranked the same as the docs' search box. cronly has no docs examples yet, so it offers no
 * MCP prompts.
 */
import { createDocsMcp, DocsMcpError, docsSearchTool } from '../../frontend/docs-kit/docs-mcp.js';
import { siteOrigin } from './dba-issuer.js';
import { ApiError } from '../utils/errors.js';

/** @type {any} */
let latestEnv = null; // the env of the request being answered; load() reads through its assets
/** @type {ReturnType<typeof createDocsMcp> | null} */
let docs = null;

/** The kit's docs answers over this deploy's assets binding (one instance per isolate). */
function docsFor(env) {
  latestEnv = env;
  // The assets change only with a deploy, which starts new isolates, so one cache key is enough.
  docs ??= createDocsMcp({
    siteName: 'cronly.org',
    load: async path => {
      if (!latestEnv.ASSETS) throw new DocsMcpError('docs_unavailable', 'The docs files are not served here', 503);
      const response = await latestEnv.ASSETS.fetch(new Request(new URL(path, siteOrigin(latestEnv))));
      if (!response.ok) throw new DocsMcpError('docs_unavailable', `${path} is not available (${response.status})`, 503);
      return response.json();
    }
  });
  return docs;
}

/** The kit's tools/list entry for docs_search. */
export const DOCS_SEARCH_TOOL = docsSearchTool('cronly.org');

/**
 * Search cronly's docs: concepts, API operations, error codes, prices, MCP tools and guides.
 * @param {object} env
 * @param {{ query: string, kind?: string, limit?: number }} args
 * @returns {Promise<{ query: string, results: object[] }>}
 */
export async function docsSearch(env, args) {
  try {
    return await docsFor(env).search(args);
  } catch (error) {
    if (error instanceof DocsMcpError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
}

/** Forget the cached index (tests). */
export function resetDocsCache() {
  docs = null;
}
