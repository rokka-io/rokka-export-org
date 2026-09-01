/**
 * Pagination over every source image of an organization.
 *
 * Three properties of rokka's pagination decide the shape of this loop; all
 * three are load-bearing, so read CLAUDE.md before changing anything here.
 */

/**
 * Crawl order. Pinned, deliberately not a CLI flag.
 *
 * Cursor pagination is Elasticsearch `search_after`, which is STRICTLY after
 * the last hit's sort tuple, so any row sharing that tuple is skipped.
 * buildSearchSort() emits only the fields you asked for, and rokka indexes
 * `created` at whole-second resolution — so the API default of a single-field
 * `created desc` silently drops rows at every page boundary as soon as more
 * than one image shares the boundary second (a bulk upload writes hundreds per
 * second). `hash` is a keyword field and unique per organization, so adding it
 * makes the tuple unique.
 *
 * Ascending, not descending, for two reasons:
 *   - images uploaded WHILE we crawl append at the tail instead of being
 *     inserted at the front, so the window never shifts under us;
 *   - it keeps filename allocation stable in --naming=name mode: a newly
 *     uploaded image can never steal the bare name from one already exported.
 */
const SORT = 'created asc,hash asc'

/**
 * Yield every source image of `organization`, page by page.
 *
 * @param {object} rokka   client from createClient()
 * @param {string} organization
 * @param {{pageSize?: number, onPage?: Function}} opts
 */
async function* crawlSourceImages(rokka, organization, opts = {}) {
  const pageSize = opts.pageSize || 500
  const onPage = opts.onPage

  // Number, or the opaque cursor string once the API starts sending one.
  let offset = 0
  let page = 0

  for (;;) {
    const res = await rokka.sourceimages.list(organization, {
      limit: pageSize,
      offset,
      sort: SORT,
    })
    const body = res.body || {}
    const items = Array.isArray(body.items) ? body.items : []

    page += 1
    if (onPage) onPage({ page, items, total: body.total, cursor: body.cursor })

    // `links.next` cannot terminate this loop: in cursor mode the API reports
    // offset 0, so getNextAndPrevUrl()'s `$total - ($limit + 0)` stays positive
    // forever and `next` is present even on the last page. An empty page is the
    // only reliable end marker.
    if (items.length === 0) break

    for (const image of items) yield image

    // `body.cursor` only appears once `total >= 10000` or we are already paging
    // by cursor. Below that the numeric offset is correct and safe; above it the
    // Elasticsearch from+size window would break, hence the switch.
    offset = body.cursor != null ? body.cursor : offset + items.length
  }
}

module.exports = { crawlSourceImages, SORT }
