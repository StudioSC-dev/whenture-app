import { describe, expect, test } from "vitest";
import { parseYearSearch, YearInputError } from "../../src/routes/year/year-search.ts";
import { parseRawSearch } from "../../src/search.ts";

const parse = (search: string) => parseYearSearch(parseRawSearch(search));

describe("show local adds local destinations with one request per change", () => {
  test("search validation: absent, true and false are valid", () => {
    expect(parse("")).toEqual({});
    expect(parse("?local=true")).toEqual({ local: true });
    expect(parse("?local=false")).toEqual({ local: false });
  });

  test("search validation: yes and a repeated key are invalid_input on local", () => {
    for (const search of [
      "?local=yes",
      "?local=true&local=false",
      "?local=",
      "?local=%22true%22",
    ]) {
      expect(() => parse(search), search).toThrow(YearInputError);
      try {
        parse(search);
      } catch (error) {
        expect(error instanceof YearInputError ? error.fields : null).toEqual(["local"]);
      }
    }
  });

  test("other search keys are ignored", () => {
    expect(parse("?local=true&from=1999-01")).toEqual({ local: true });
    expect(parse("?from=nonsense")).toEqual({});
  });
});
