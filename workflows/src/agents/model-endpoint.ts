/** Public endpoint identity, validated before capsules or admission persist it.
 * Only the API prefixes used by this runtime are supported. Arbitrary path
 * segments can carry credentials just as userinfo and query strings can. */
export function assertPublicModelEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new TypeError("Unsafe public model endpoint"); }
  const prefixes = ["", "/", "/v1", "/api/v1", "/backend-api"];
  if (url.username || url.password || url.search || url.hash
    || !prefixes.some(prefix => value === `${url.origin}${prefix}`
      || (prefix !== "" && prefix !== "/" && value === `${url.origin}${prefix}/`))
    || (url.protocol !== "https:" && !(url.protocol === "http:"
      && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) {
    throw new TypeError("Unsafe public model endpoint");
  }
  return value;
}
