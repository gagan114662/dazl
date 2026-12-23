"""Compare the server-rendered main element with the approved beta content, without logging HTML."""
import re
import sys
from html.parser import HTMLParser

COPY = """dazl ✳ Open Dazl ↗ Plans and pricing Free during beta. No credit card required. Beta access Free {allowance} Get started → What’s included ✓ Find companies Describe who you want to reach and where. Look for changes like a hiring push or a new office. ✓ See why now Read the source behind each lead and see the date when one is available. ✓ Start a conversation Review contact details when available. Edit the email draft and decide whether to send it. {offer}Pricing questions Will I be charged when beta ends? + {terms} Why does a search show a dollar amount? + Dazl covers the provider cost shown on free searches. Your search budgets and account limits still apply. If your workspace already uses a separate AI provider, that provider bills you directly. Can I buy more searches? + {faq} Still have questions? support@dazl.ai"""
LEGACY_TERMS = "dazl is free during the beta. We don't charge you anything. We'll give at least 30 days' notice by email before any paid plan starts, and nothing will be charged without you choosing a plan."
BETA_TERMS = "The beta plan stays free unless you choose to subscribe. We’ll give at least 30 days' notice by email before ending free beta access. Your account will never switch to a paid plan automatically."
FREE_FAQ = "Payments are not available. There is nothing to buy on this page. Check your plan in the app for your remaining allowance."
PRO_OFFER = ("Pro · US$49 per month Import people who comment on posts. Dazl still pays for your free searches. Pro doesn’t add more. "
             "To search without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace. "
             "Your provider bills you separately. Spending limits still apply. You can’t add a new key. "
             "Renews monthly until canceled. You can stay on Free. Review Pro in Dazl → ")
PRO_LINK = "Review the optional Pro plan"
PRO_FAQ = "No. Pro does not increase your free search allowance. " + PRO_LINK
ALLOWANCE = re.compile(r"While dazl is in testing, searches are limited to a few early accounts\. New accounts join the waiting list\.|Free searches are currently unavailable\.|With Google: up to \d+ free search(?:es)?\.(?: With email: \d+ free search(?:es)?\.)?|Checking search limits…")
LINKS = ["/", "/app", "/app", "mailto:support@dazl.ai"]
STREAM_PLACEHOLDER = re.compile(r"B:[0-9a-f]+")


def hidden(attributes):
    style = re.sub(r"\s+", "", attributes.get("style") or "").lower()
    return (
        "hidden" in attributes or "inert" in attributes
        or set((attributes.get("class") or "").split()) & {"hidden", "invisible", "sr-only", "opacity-0"}
        or re.search(r"display:none|visibility:hidden|opacity:0(?:;|$)", style)
    )


class Pricing(HTMLParser):
    def __init__(self):
        super().__init__()
        self.inside = self.found = False
        self.in_placeholder = False
        self.parents = []
        self.links = []
        self.words = []
        self.segment_positions = []
        self.billing_labels = []
        self.billing_text = None

    def handle_starttag(self, tag, attrs):
        if self.in_placeholder:
            raise ValueError("markup inside a streaming placeholder")
        if not self.inside and tag != "main":
            attrs_map = dict(attrs)
            if self.found and tag == "div" and re.fullmatch("S:[0-9a-f]+", attrs_map.get("id") or ""):
                if any(name in {"template", "noscript"} or hidden(a) for name, a in self.parents):
                    raise ValueError("inactive pricing stream")
                self.segment_positions.append(self.getpos())
            if tag not in {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}:
                self.parents.append((tag, attrs_map))
            return
        if tag == "main":
            for name, attributes in self.parents:
                if name in {"template", "noscript"} or hidden(attributes) or attributes.get("aria-hidden") == "true":
                    raise ValueError("hidden main container")
            if self.found:
                raise ValueError("multiple main elements")
            self.found = self.inside = True
        if not self.inside:
            return
        a = dict(attrs)
        # React streams an empty boundary marker before the visible Suspense fallback.
        if tag == "template" and len(attrs) == 1 and STREAM_PLACEHOLDER.fullmatch(a.get("id") or ""):
            self.in_placeholder = True
            return
        if (tag in {"script", "style", "template", "noscript", "iframe", "form", "button", "input", "object", "embed"}
                or hidden(a)
                or (a.get("aria-hidden") == "true" and tag not in {"svg", "span"})):
            raise ValueError("hidden content or unexpected control")
        if tag == "a":
            self.links.append(a.get("href"))
            if a.get("href") == "/app/billing":
                self.billing_text = []
        elif "href" in a:
            raise ValueError("unexpected link")

    def handle_startendtag(self, tag, attrs):
        if self.inside and tag == "template":
            raise ValueError("streaming placeholder must have an end tag")
        super().handle_startendtag(tag, attrs)

    def handle_endtag(self, tag):
        if self.in_placeholder:
            if tag != "template":
                raise ValueError("unclosed streaming placeholder")
            self.in_placeholder = False
            return
        if tag == "a" and self.billing_text is not None:
            self.billing_labels.append(" ".join(" ".join(self.billing_text).split()))
            self.billing_text = None
        if tag == "main":
            self.inside = False
        elif not self.inside and self.parents and self.parents[-1][0] == tag:
            self.parents.pop()

    def handle_data(self, data):
        if self.in_placeholder:
            if data.strip():
                raise ValueError("text inside a streaming placeholder")
            return
        if self.inside:
            self.words.append(data)
            if self.billing_text is not None:
                self.billing_text.append(data)


# The pricing page uses Next's partial prerender. The initial main contains
# empty placeholders. Each completed segment is followed by a script linking
# it to exactly one boundary. Read only that narrow wire format, without
# executing scripts or treating arbitrary hidden text as visible content.
BOUNDARY = re.compile(r'<!--\$\?--><template id="B:([0-9a-f]+)"></template>(Checking search limits…)?<!--/\$-->')
SEGMENT = re.compile(
    r'<div hidden id="S:([0-9a-f]+)">((?:(?!<div hidden\b|<script\b).)*?)</div>'
    r'<script(?: nonce="[A-Za-z0-9+/=_-]+")?>(?:\$RB=\[\];(?:(?!</script>).)*;)?\$RC\("B:\1","S:\1"\)</script>', re.S,
)


def resolve_pricing(html):
    shell, end, tail = html.partition("</main>")
    # Count real segment elements only, never a commented-out section or the
    # serialized HTML repeated inside a script.
    source = Pricing()
    source.feed(html)
    source.close()
    lines = [0] + [m.end() for m in re.finditer("\n", html)]
    segments = {}
    for line, column in source.segment_positions:
        piece = SEGMENT.match(html, lines[line - 1] + column)
        if not piece:
            continue
        slot, content = piece.groups()
        if slot in segments or re.search(r"</?(?:main|template)\b", content, re.I):
            raise ValueError("unexpected streamed pricing content")
        segments[slot] = content

    def replace(match):
        slot, fallback = match.groups()
        if slot not in segments:
            # Retain support for the original streamed beta allowance.
            if fallback:
                return fallback
            raise ValueError("missing streamed offer")
        return segments.pop(slot)

    resolved = BOUNDARY.sub(replace, shell)
    return resolved + end + tail


def approved(html, production):
    page = Pricing()
    page.feed(resolve_pricing(html))
    page.close()
    # React can split the dollar sign and the numeric value with a text boundary.
    text = " ".join(" ".join(page.words).split()).replace("Pro · US$ 49 per month", "Pro · US$49 per month")
    normalized, count = ALLOWANCE.subn("{allowance}", text)
    if page.inside or count != 1:
        return False
    if not production:
        return page.links == LINKS and any(
            normalized == COPY.format(allowance="{allowance}", terms=terms, offer="", faq=FREE_FAQ)
            for terms in (LEGACY_TERMS, BETA_TERMS))
    # A missing production configuration renders free-only pricing. That must
    # fail this release even if the build and free beta are healthy.
    return (page.links == LINKS[:3] + ["/app/billing", "/app/billing"] + LINKS[3:]
            and page.billing_labels == ["Review Pro in Dazl →", PRO_LINK]
            and normalized == COPY.format(allowance="{allowance}", terms=BETA_TERMS, offer=PRO_OFFER, faq=PRO_FAQ))


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--production"]):
        sys.exit("usage: beta_pricing.py [--production]")
    try:
        if not approved(sys.stdin.read(), sys.argv[1:] == ["--production"]):
            sys.exit("pricing text or destinations changed")
    except ValueError:
        sys.exit("unexpected pricing markup")
