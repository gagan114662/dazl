"""Compare the server-rendered main element with the approved beta content, without logging HTML."""
import re
import sys
from html.parser import HTMLParser

COPY = """dazl ✳ Open Dazl ↗ Plans and pricing Free during beta. No credit card required. Beta access Free {allowance} Get started → What’s included ✓ Find companies Describe who you want to reach and where. Look for changes like a hiring push or a new office. ✓ See why now Read the source behind each lead and see the date when one is available. ✓ Start a conversation Review contact details when available. Edit the email draft and decide whether to send it. Pricing questions Will I be charged when beta ends? + dazl is free during the beta. We don't charge you anything. We'll give at least 30 days' notice by email before any paid plan starts, and nothing will be charged without you choosing a plan. Why does a search show a dollar amount? + Dazl covers the provider cost shown on free searches. Your search budgets and account limits still apply. If you connect your own AI provider, its usage charges are separate. Can I buy more searches? + Payments are not available. There is nothing to buy on this page. Check your plan in the app for your remaining allowance. Still have questions? support@dazl.ai"""
ALLOWANCE = re.compile(r"Free searches are currently unavailable\.|With Google: up to \d+ free search(?:es)?\.(?: With email: \d+ free search(?:es)?\.)?|Checking search limits…")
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

    def handle_starttag(self, tag, attrs):
        if self.in_placeholder:
            raise ValueError("markup inside a streaming placeholder")
        if not self.inside and tag != "main":
            attrs_map = dict(attrs)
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


page = Pricing()
page.feed(sys.stdin.read())
page.close()
text = " ".join(" ".join(page.words).split())
normalized, count = ALLOWANCE.subn("{allowance}", text)
if page.inside or page.links != LINKS or count != 1 or normalized != COPY:
    sys.exit("pricing text or destinations changed")
