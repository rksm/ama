// A Markdown file that a module imports as its text, with
// `with { type: "text" }`, so that the compiled build holds it too.
declare module "*.md" {
  const text: string;
  export default text;
}
