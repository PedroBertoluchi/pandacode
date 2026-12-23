export function setText(element: Element, value: string): void {
  const text = element.firstChild;
  if (text?.nodeType === 3 && !text.nextSibling) (text as Text).data = value; else element.textContent = value;
}
