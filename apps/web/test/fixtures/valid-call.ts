import { createApiClient } from "../../src/api/client.ts";
import type { components } from "../../src/api/schema.gen.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const client = createApiClient({
  baseUrl: "http://localhost",
  getToken: () => "token",
  onUnauthorized: () => {},
});

export async function validMonthCall() {
  const { data } = await client.GET("/v1/destinations/{destinationId}/month", {
    params: {
      path: { destinationId: "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f" },
      query: { month: "2027-02", cabin: "economy", origin: "MNL" },
    },
  });
  type SuccessIsMonthResponse = Expect<
    Equal<typeof data, components["schemas"]["MonthResponse"] | undefined>
  >;
  return data as SuccessIsMonthResponse extends true ? typeof data : never;
}
