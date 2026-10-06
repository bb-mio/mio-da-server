import os
import json, subprocess, sys

TOKEN_CMD = "grep -m1 '^MIO_BEARER_TOKEN=' /Users/brandon/Documents/Projects/KibanaToolUI/.env 2>/dev/null | cut -d= -f2-"
TOKEN = subprocess.run(TOKEN_CMD, shell=True, capture_output=True, text=True).stdout.strip()
if not TOKEN:
    TOKEN = os.environ['MIO_TOKEN']

PAGE_ID = 397106
PAGE_HASH = "d7GNq"
HUB_HASH = "KGR1qeMR07"
PLAYLIST_ID = 342162
FILE_ID = 5473507

def doc(text):
    return json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]})

sections = [
    # 1. Feature Section
    {
        "type": "feature",
        "label": "Feature Section",
        "page_id": PAGE_ID,
        "position": 0,
        "title": doc("Feature Section — highlights a single video"),
        "model_type": "App\\File",
        "model_id": FILE_ID,
        "settings": {
            "textTheme": "light",
            "background": {"type": "custom-color", "color": "#1a1a2e"}
        }
    },
    # 2. Scroll Section
    {
        "type": "scroll",
        "label": "Scroll Section",
        "page_id": PAGE_ID,
        "position": 1,
        "title": doc("Scroll Section — horizontal row of your playlist"),
        "model_type": "App\\Playlist",
        "model_id": PLAYLIST_ID,
        "settings": {
            "type": "playlist",
            "background": {"type": "custom-color", "color": "#16213e"},
            "textTheme": "light"
        }
    },
    # 3. Grid Section
    {
        "type": "grid",
        "label": "Grid Section",
        "page_id": PAGE_ID,
        "position": 2,
        "title": doc("Grid Section — vertical grid of your playlist"),
        "model_type": "App\\Playlist",
        "model_id": PLAYLIST_ID,
        "settings": {
            "type": "playlist",
            "background": {"type": "custom-color", "color": "#0f3460"},
            "textTheme": "light"
        }
    },
    # 4. Carousel Section
    {
        "type": "carousel",
        "label": "Carousel Section",
        "page_id": PAGE_ID,
        "position": 3,
        "title": doc("Carousel Section — swipeable slides"),
        "settings": {
            "background": {"type": "custom-color", "color": "#533483"},
            "textTheme": "light"
        },
        "blocks": [
            {
                "type": "carousel-slide",
                "label": "Slide 1",
                "page_id": PAGE_ID,
                "position": 0,
                "title": doc("Slide 1"),
                "settings": {"thumbnail": {"url": "https://picsum.photos/seed/slide1/1200/600"}, "textTheme": "light"}
            },
            {
                "type": "carousel-slide",
                "label": "Slide 2",
                "page_id": PAGE_ID,
                "position": 1,
                "title": doc("Slide 2"),
                "settings": {"thumbnail": {"url": "https://picsum.photos/seed/slide2/1200/600"}, "textTheme": "light"}
            },
            {
                "type": "carousel-slide",
                "label": "Slide 3",
                "page_id": PAGE_ID,
                "position": 2,
                "title": doc("Slide 3"),
                "settings": {"thumbnail": {"url": "https://picsum.photos/seed/slide3/1200/600"}, "textTheme": "light"}
            }
        ]
    },
    # 5. Search Section
    {
        "type": "search",
        "label": "Search Section",
        "page_id": PAGE_ID,
        "position": 4,
        "settings": {
            "showTitle": True,
            "showSubtitle": True,
            "title": "Search Section",
            "subtitle": "A full-width search bar members can use to find content.",
            "searchPlaceholder": "Search for anything...",
            "background": {"type": "custom-color", "color": "#e8f4f8"},
            "textTheme": "dark"
        }
    },
    # 6. Columns Section (type: row, 2 equal columns)
    {
        "type": "row",
        "label": "Columns Section",
        "page_id": PAGE_ID,
        "position": 5,
        "settings": {
            "columns": 2,
            "background": {"type": "custom-color", "color": "#f9f9f9"},
            "textTheme": "dark"
        },
        "blocks": [
            {
                "type": "column",
                "label": "Column",
                "page_id": PAGE_ID,
                "position": 0,
                "settings": {"size": 50},
                "blocks": [
                    {
                        "type": "headline",
                        "label": "Headline",
                        "page_id": PAGE_ID,
                        "position": 0,
                        "title": doc("Columns Section")
                    },
                    {
                        "type": "text",
                        "label": "Paragraph",
                        "page_id": PAGE_ID,
                        "position": 1,
                        "settings": {
                            "value": json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Use Columns to arrange images, headings, and text side by side. Great for feature comparisons, bios, or benefits."}]}]})
                        }
                    }
                ]
            },
            {
                "type": "column",
                "label": "Column",
                "page_id": PAGE_ID,
                "position": 1,
                "settings": {"size": 50},
                "blocks": [
                    {
                        "type": "headline",
                        "label": "Headline",
                        "page_id": PAGE_ID,
                        "position": 0,
                        "title": doc("Right Column")
                    },
                    {
                        "type": "text",
                        "label": "Paragraph",
                        "page_id": PAGE_ID,
                        "position": 1,
                        "settings": {
                            "value": json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"You can have 2, 3, or 4 columns. Each column holds its own stack of content blocks."}]}]})
                        }
                    }
                ]
            }
        ]
    },
    # 7. Sidebar Section (type: row, asymmetric 66/33)
    {
        "type": "row",
        "label": "Sidebar Section",
        "page_id": PAGE_ID,
        "position": 6,
        "settings": {
            "columns": 2,
            "background": {"type": "custom-color", "color": "#fff8f0"},
            "textTheme": "dark"
        },
        "blocks": [
            {
                "type": "column",
                "label": "Main Content",
                "page_id": PAGE_ID,
                "position": 0,
                "settings": {"size": 66},
                "blocks": [
                    {
                        "type": "headline",
                        "label": "Headline",
                        "page_id": PAGE_ID,
                        "position": 0,
                        "title": doc("Sidebar Section")
                    },
                    {
                        "type": "text",
                        "label": "Paragraph",
                        "page_id": PAGE_ID,
                        "position": 1,
                        "settings": {
                            "value": json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"The Sidebar layout gives you an asymmetric two-column row: a wider main area plus a narrow sidebar. Perfect for a main video with supporting info alongside it."}]}]})
                        }
                    }
                ]
            },
            {
                "type": "column",
                "label": "Sidebar",
                "page_id": PAGE_ID,
                "position": 1,
                "settings": {"size": 33},
                "blocks": [
                    {
                        "type": "headline",
                        "label": "Headline",
                        "page_id": PAGE_ID,
                        "position": 0,
                        "title": doc("Sidebar (33%)")
                    },
                    {
                        "type": "text",
                        "label": "Paragraph",
                        "page_id": PAGE_ID,
                        "position": 1,
                        "settings": {
                            "value": json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"This narrower column is the sidebar. Use it for links, CTAs, or supplementary info."}]}]})
                        }
                    }
                ]
            }
        ]
    }
]

payload = json.dumps({"sections": sections})

result = subprocess.run(
    ["curl", "-s", "-X", "PUT",
     f"https://app.membership.io/api/internal/v2/hubs/{HUB_HASH}/pages/{PAGE_HASH}",
     "-H", f"Authorization: Bearer {TOKEN}",
     "-H", "accept: application/json",
     "-H", "content-type: application/json",
     "-d", payload],
    capture_output=True, text=True
)

try:
    d = json.loads(result.stdout)
    print("PUT ok, page id =", d.get("id"), "hash =", d.get("hash"))
    print("sections in response:", len(d.get("sections", [])))
except Exception as e:
    print("Parse error:", e)
    print("Raw (500):", result.stdout[:500])
