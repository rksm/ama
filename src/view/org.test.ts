import { expect, test } from "bun:test";
import { orgFilterQuery, readOrgFilters } from "./org.ts";

test("the query of the tree's filters reads back as the same filters", () => {
  const filters = {
    search: "tide gaps",
    state: "open" as const,
    tags: ["a", "b_c"],
  };
  const query = orgFilterQuery(filters);
  expect(String(query)).toBe("search=tide+gaps&state=open&tag=a&tag=b_c");
  expect(readOrgFilters(query)).toEqual({ filters, errors: [] });
  expect(String(orgFilterQuery({ search: "", state: null, tags: [] }))).toBe(
    "",
  );
});
