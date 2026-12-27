import { createApiClient } from "../../src/api/client.ts";

const client = createApiClient({
  baseUrl: "http://localhost",
  getToken: () => "token",
  onUnauthorized: () => {},
});

export async function invalidMonthCalls() {
  // A cabin outside the enum.
  const badValue = client.GET("/v1/destinations/{destinationId}/month", {
    params: {
      path: { destinationId: "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f" },
      query: { month: "2027-02", cabin: "steerage", origin: "MNL" },
    },
  });
  // A required query parameter (origin) left out.
  const missing = client.GET("/v1/destinations/{destinationId}/month", {
    params: {
      path: { destinationId: "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f" },
      query: { month: "2027-02", cabin: "economy" },
    },
  });
  return [badValue, missing];
}
