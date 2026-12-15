import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Markdown } from "./markdown";

describe("Markdown", () => {
  it("renders an unlabelled one-line fence as a code block", () => {
    render(<Markdown>{"Run:\n\n```\necho hello\n```"}</Markdown>);
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    expect(screen.getByText("echo hello").closest("pre")).not.toBeNull();
  });

  it("keeps inline code inline", () => {
    render(<Markdown>{"Call `run()` first."}</Markdown>);
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
    expect(screen.getByText("run()").tagName).toBe("CODE");
  });
});
