/** Explicit build profile only; existing production/beta GraphQL builds stay unchanged. */
export function isLighthouse3Endpoint(endpoint: string): boolean {
  return (
    endpoint === 'https://app.lhdao.top/api/v3' ||
    endpoint === 'https://app.lhdaobeta.top/lighthouse3.0/api/v3'
  )
}
