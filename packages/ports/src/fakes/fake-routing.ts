import type { LatLng, TravelMode } from "../geo.ts";
import { type RouteOptions, type RouteResult, type Routing, RoutingError } from "../routing.ts";

export interface RouteFixture {
  readonly from: LatLng;
  readonly to: LatLng;
  readonly mode: TravelMode;
  readonly result: RouteResult;
}

const same = (a: LatLng, b: LatLng): boolean => a.lat === b.lat && a.lng === b.lng;

/** Fixture-backed Routing for tests and dev. An unlisted leg throws `no_route`. */
export class FakeRouting implements Routing {
  readonly #fixtures: readonly RouteFixture[];

  constructor(fixtures: readonly RouteFixture[] = []) {
    this.#fixtures = fixtures;
  }

  async estimate(
    from: LatLng,
    to: LatLng,
    mode: TravelMode,
    _options?: RouteOptions,
  ): Promise<RouteResult> {
    const hit = this.#fixtures.find((f) => f.mode === mode && same(f.from, from) && same(f.to, to));
    if (!hit) throw new RoutingError("no_route", "no fixture for this leg");
    return hit.result;
  }
}
