import type {
  MarketplaceListing,
  MarketplaceListingDetail,
  SearchResult,
} from "./types.js";

export function parseSearchResponse(data: unknown): SearchResult {
  try {
    const root = data as any;
    const feedUnits = root?.data?.marketplace_search?.feed_units;

    if (!feedUnits) {
      return { listings: [], hasNextPage: false, endCursor: null };
    }

    const edges = feedUnits.edges ?? [];
    const pageInfo = feedUnits.page_info ?? {};

    const listings: MarketplaceListing[] = edges
      .map((edge: any) => {
        const node = edge?.node;
        const listing = node?.listing;
        // Facebook now returns MarketplaceFeedListingStoryObject /
        // MarketplaceFeedGeneralListingObject nodes that only carry the
        // listing id (story_key) instead of the full listing object. Emit a
        // stub in that case; searchListings enriches it from the item page.
        const id = listing?.id ?? node?.story_key;
        if (!id) return null;

        return {
          id: String(id),
          title: listing?.marketplace_listing_title ?? "",
          price:
            listing?.listing_price?.formatted_amount ??
            listing?.listing_price?.amount ??
            "N/A",
          location:
            listing?.location?.reverse_geocode?.city_page?.display_name ??
            listing?.location?.reverse_geocode?.city ??
            "Unknown",
          imageUrl: listing?.primary_listing_photo?.image?.uri ?? "",
          sellerName: listing?.marketplace_listing_seller?.name ?? "Unknown",
          postedDate: listing?.creation_time
            ? new Date(listing.creation_time * 1000).toISOString()
            : "",
          url: `https://www.facebook.com/marketplace/item/${id}/`,
          isPending: listing?.is_pending ?? false,
        };
      })
      .filter(Boolean) as MarketplaceListing[];

    return {
      listings,
      hasNextPage: pageInfo.has_next_page ?? false,
      endCursor: pageInfo.end_cursor ?? null,
    };
  } catch {
    return { listings: [], hasNextPage: false, endCursor: null };
  }
}

function walkJson(value: unknown, visit: (obj: Record<string, any>) => void, seen = new Set<unknown>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, visit, seen);
    return;
  }
  const obj = value as Record<string, any>;
  visit(obj);
  for (const child of Object.values(obj)) walkJson(child, visit, seen);
}

function priceText(obj: Record<string, any>): string {
  const formatted =
    typeof obj.formatted_price === "string"
      ? obj.formatted_price
      : obj.formatted_price?.text;
  return (
    formatted ??
    obj.listing_price?.formatted_amount ??
    obj.listing_price?.amount ??
    "N/A"
  );
}

function locationText(obj: Record<string, any>): string {
  const direct =
    typeof obj.location_text === "string"
      ? obj.location_text
      : obj.location_text?.text;
  return (
    direct ??
    obj.location?.reverse_geocode?.city_page?.display_name ??
    obj.location?.reverse_geocode?.city ??
    "Unknown"
  );
}

function listingFromRaw(obj: Record<string, any>): MarketplaceListing {
  const id = String(obj.id);
  return {
    id,
    title: obj.marketplace_listing_title,
    price: priceText(obj),
    location: locationText(obj),
    imageUrl: obj.primary_listing_photo?.image?.uri ?? "",
    sellerName: obj.marketplace_listing_seller?.name ?? "Unknown",
    postedDate: obj.creation_time
      ? new Date(obj.creation_time * 1000).toISOString()
      : "",
    url: `https://www.facebook.com/marketplace/item/${id}/`,
    isPending: obj.is_pending ?? false,
  };
}

function collectHtmlListings(
  html: string
): Array<{ raw: Record<string, any>; listing: MarketplaceListing }> {
  const found = new Map<
    string,
    { raw: Record<string, any>; listing: MarketplaceListing }
  >();
  const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/g;
  let match: RegExpExecArray | null;

  while ((match = scriptRe.exec(html)) !== null) {
    const body = match[1];
    if (!body.includes("marketplace_listing_title")) continue;

    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      continue;
    }

    walkJson(data, (obj) => {
      if (typeof obj.marketplace_listing_title !== "string" || !obj.id) return;
      const listing = listingFromRaw(obj);
      const existing = found.get(listing.id);
      // Keep the richest occurrence of a listing.
      if (!existing || Object.keys(obj).length > Object.keys(existing.raw).length) {
        found.set(listing.id, { raw: obj, listing });
      }
    });
  }

  return [...found.values()];
}

/**
 * Extract Marketplace listings from data embedded in a Facebook HTML page.
 * The page inlines its Relay payload as JSON inside <script> tags.
 */
export function parseListingsFromHtml(html: string): MarketplaceListing[] {
  return collectHtmlListings(html).map((entry) => entry.listing);
}

/**
 * Extract the main listing's details from a Marketplace item page. The item
 * page embeds a carousel of other listings too, so pick the object carrying
 * detail-only fields (story, description, lead-gen form, condition).
 */
export function parseListingDetailFromHtml(
  html: string,
  listingId: string
): MarketplaceListingDetail | null {
  const candidates = collectHtmlListings(html);
  if (candidates.length === 0) return null;

  const isMain = (raw: Record<string, any>) =>
    Boolean(
      raw.story ||
        raw.redacted_description ||
        raw.marketplace_lead_gen_form ||
        raw.condition
    );
  const chosen =
    candidates.find((c) => isMain(c.raw)) ??
    candidates.find((c) => c.listing.id === listingId) ??
    candidates[0];

  const { raw, listing } = chosen;
  const description =
    (typeof raw.redacted_description === "string"
      ? raw.redacted_description
      : raw.redacted_description?.text) ??
    raw.story?.message?.text ??
    "";

  return {
    ...listing,
    id: listingId,
    url: `https://www.facebook.com/marketplace/item/${listingId}/`,
    description,
    images: listing.imageUrl ? [listing.imageUrl] : [],
    condition: typeof raw.condition === "string" ? raw.condition : "",
    seller: {
      name: listing.sellerName,
      profileUrl: "",
    },
  };
}

export function parseListingDetailFromPage(
  html: string,
  listingId: string
): MarketplaceListingDetail {
  // Facebook embeds listing data as JSON in script tags.
  // Look for structured data or relay-style data payloads.

  const detail: MarketplaceListingDetail = {
    id: listingId,
    title: "",
    description: "",
    price: "",
    location: "",
    imageUrl: "",
    images: [],
    sellerName: "",
    postedDate: "",
    url: `https://www.facebook.com/marketplace/item/${listingId}/`,
    isPending: false,
    condition: "",
    seller: { name: "", profileUrl: "" },
  };

  // Try to extract from meta tags first (most reliable)
  const titleMatch = html.match(
    /<meta\s+property="og:title"\s+content="([^"]*)"/
  );
  if (titleMatch) detail.title = decodeHtmlEntities(titleMatch[1]);

  const descMatch = html.match(
    /<meta\s+property="og:description"\s+content="([^"]*)"/
  );
  if (descMatch) detail.description = decodeHtmlEntities(descMatch[1]);

  const imageMatch = html.match(
    /<meta\s+property="og:image"\s+content="([^"]*)"/
  );
  if (imageMatch) {
    detail.imageUrl = decodeHtmlEntities(imageMatch[1]);
    detail.images.push(detail.imageUrl);
  }

  // Try to extract price from embedded JSON
  const priceMatch =
    html.match(/"formatted_amount"\s*:\s*"([^"]+)"/) ??
    html.match(/"price"\s*:\s*"([^"]+)"/) ??
    html.match(/\"amount\"\s*:\s*"([^"]+)"/);
  if (priceMatch) detail.price = priceMatch[1];

  // Extract additional images
  const imageRegex = /marketplace_listing_photos.*?"uri"\s*:\s*"([^"]+)"/g;
  let imgMatch;
  while ((imgMatch = imageRegex.exec(html)) !== null) {
    const url = imgMatch[1].replace(/\\\//g, "/");
    if (!detail.images.includes(url)) {
      detail.images.push(url);
    }
  }

  // Extract seller name
  const sellerMatch = html.match(
    /"marketplace_listing_seller"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"/
  );
  if (sellerMatch) {
    detail.sellerName = sellerMatch[1];
    detail.seller.name = sellerMatch[1];
  }

  // Extract condition
  const conditionMatch = html.match(
    /"condition_text"\s*:\s*"([^"]+)"/
  ) ?? html.match(/"condition"\s*:\s*"([^"]+)"/);
  if (conditionMatch) detail.condition = conditionMatch[1];

  // Extract location
  const locationMatch = html.match(
    /"location_text"\s*:\s*\{[^}]*"text"\s*:\s*"([^"]+)"/
  ) ?? html.match(/"reverse_geocode_city"\s*:\s*"([^"]+)"/);
  if (locationMatch) detail.location = locationMatch[1];

  return detail;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'");
}
