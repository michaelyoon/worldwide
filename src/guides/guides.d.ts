// Guides are Markdown imported as text (`with { type: 'text' }`), so `bun build --compile` embeds them.
declare module '*.md' {
  const text: string;
  export default text;
}
