import { walkingEstimate } from "@whenture/core";
import {
  type LatLng,
  type RouteResult,
  type Routing,
  RoutingError,
  type TravelMode,
} from "@whenture/ports";

/**
 * The MVP `Routing`: the on-phone walking estimate behind the port. Only `walking` is
 * supported; any other mode throws `RoutingError("unsupported_mode")`. Results are always
 * labelled `kind: "estimate"`.
 */
export class WalkingEstimateRouting implements Routing {
  async estimate(from: LatLng, to: LatLng, mode: TravelMode): Promise<RouteResult> {
    if (mode !== "walking") {
      throw new RoutingError("unsupported_mode", `no estimate for mode ${mode}`);
    }
    const { minutes, meters } = walkingEstimate(from, to);
    return { kind: "estimate", minutes, meters };
  }
}
