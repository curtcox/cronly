// The federated docs search box (devicebasedauth.org docs kit, vendored in /docs-kit/): searches
// this site's index and, in the background, the sibling sites'. Queries never leave the browser.
import { mountSearch } from '/docs-kit/search-ui.js';

const host = document.querySelector('[data-docs-search]');
if (host) mountSearch(host);
