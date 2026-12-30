/** Dynamic test groups use the same key on both gateways, without the internal g prefix. */
export function groupKeyHeaders(): Record<string, string> {
  const key = process.env.GROUP_KEY?.trim();
  return key ? { SKRouteTag: key, Server_Group_Key: key } : {};
}
