/**
 * Places services on the live map.
 *
 * The graph itself always comes from the API (`/topology`, backed by
 * config/topology.mojaloop.json). Nothing here knows a service by name: each service sits
 * one layer after the furthest service that calls it, so traffic always reads in one
 * direction whatever the graph looks like.
 */

export interface Edge {
  from: string;
  to: string;
}

export interface Placement {
  service: string;
  /** 0..1 along the direction traffic moves. */
  along: number;
  /** 0..1 across it. */
  across: number;
  layer: number;
  /** Nothing calls this service, so payments enter the platform here. */
  isEntry: boolean;
}

export function placeServices(services: string[], edges: Edge[]): Placement[] {
  const known = new Set(services);
  const usable = edges.filter((edge) => known.has(edge.from) && known.has(edge.to));
  const layer = new Map(services.map((service) => [service, 0]));

  // Longest path by relaxation. Bounded by the service count, so a cycle in the graph
  // gives a slightly odd picture rather than an endless loop.
  for (let pass = 0; pass < services.length; pass += 1) {
    let moved = false;
    for (const { from, to } of usable) {
      const wanted = Math.min((layer.get(from) ?? 0) + 1, services.length - 1);
      if (wanted > (layer.get(to) ?? 0)) {
        layer.set(to, wanted);
        moved = true;
      }
    }
    if (!moved) break;
  }

  const used = [...new Set(layer.values())].sort((a, b) => a - b);
  const across = new Map<string, number>();
  return used.flatMap((value, layerIndex) => {
    // Sit each service level with its callers. The API's own order says nothing about the
    // graph, and following it can run a link straight behind an unrelated service.
    const level = (service: string) => {
      const callers = usable.filter((edge) => edge.to === service).flatMap((edge) => across.get(edge.from) ?? []);
      return callers.length ? callers.reduce((sum, at) => sum + at, 0) / callers.length : 0.5;
    };
    const members = services
      .filter((service) => layer.get(service) === value)
      .map((service) => ({ service, level: level(service) }))
      .sort((a, b) => a.level - b.level);
    return members.map(({ service }, index) => {
      const place = members.length === 1 ? 0.5 : index / (members.length - 1);
      across.set(service, place);
      return {
        service,
        layer: layerIndex,
        along: used.length === 1 ? 0.5 : layerIndex / (used.length - 1),
        across: place,
        isEntry: !usable.some((edge) => edge.to === service),
      };
    });
  });
}
