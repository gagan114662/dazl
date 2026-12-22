// Chromium hides a nonce's HTML attribute value; the DOM property retains it for trusted test instrumentation.
export async function addTestTag(page, tagName, content) {
  return page.evaluateHandle(({ tagName, content }) => {
    const tag = document.createElement(tagName)
    const nonce = [...document.scripts].find(script => script.nonce)?.nonce
    if (nonce) tag.nonce = nonce
    tag.textContent = content
    document.head.appendChild(tag)
    if (tagName === 'style' && !tag.sheet) throw new Error('The test stylesheet was blocked by the page policy')
    return tag
  }, { tagName, content })
}
