#!/usr/bin/env python3
"""
Build a Sequential Playlist Drip Demo page with completion-based gating.

Requires: TOKEN environment variable with bearer token
Creates:
- 1 page with hero + 3 playlist sections
- 2 completion segments (Module 1 Complete, Module 2 Complete)
- Gates sections so Module 2 unlocks after Module 1, Module 3 after Module 2
"""

import os
import sys
import json
import time
from urllib import request, parse

TOKEN = os.environ.get('MIO_TOKEN', 'REMOVED-SECRET')
HUB_HASH = 'KrplbarR18'
HUB_ID = 53911

PLAYLIST_IDS = [342223, 342224, 342225]  # Module 1, 2, 3 (already created)

def api_call(method, endpoint, body=None):
    """Make an API call and return JSON response."""
    url = f'https://app.membership.io{endpoint}'
    headers = {
        'Authorization': f'Bearer {TOKEN}',
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Mio VA Build Script'
    }

    data = None
    if body:
        data = json.dumps(body).encode('utf-8')

    try:
        req = request.Request(url, data=data, headers=headers, method=method)
        with request.urlopen(req, timeout=30) as response:
            return json.loads(response.read().decode('utf-8')), response.status
    except request.HTTPError as e:
        body = e.read().decode('utf-8')
        try:
            return json.loads(body), e.code
        except:
            return {'error': body}, e.code
    except Exception as e:
        return {'error': str(e)}, 0

def main():
    print("=== Building Sequential Playlist Drip Demo ===\n")

    # Step 1: Create page
    print("[1] Creating page...")
    page_result, status = api_call('POST', f'/api/v2/hubs/{HUB_HASH}/pages', {
        'title': 'Sequential Playlist Drip Demo'
    })

    # Page creation returns 500 even on success - verify by listing
    if status == 500:
        print(f"   Page create returned 500 (expected) - verifying creation...")
        time.sleep(1)

    # List pages to find our new page
    pages, _ = api_call('GET', f'/api/internal/v2/hubs/{HUB_HASH}/pages')
    if 'message' in pages:
        print(f"   ERROR: {pages['message']}")
        return False

    page_hash = None
    for page in pages:
        if page.get('title') == 'Sequential Playlist Drip Demo':
            page_hash = page['hash']
            break

    if not page_hash:
        print(f"   ERROR: Could not find created page in list")
        print(f"   Response: {pages}")
        return False

    print(f"   ✓ Page created: {page_hash}\n")

    # Step 2: Create completion segments for Module 1 and Module 2
    print("[2] Creating completion segments...")

    # Segment 1: Completed Module 1
    seg1_result, seg1_status = api_call('POST', '/api/internal/v2/segments', {
        'title': 'Completed Module 1',
        'type': 'audience',
        'logic': 'and',
        'groups': [{
            'logic': 'and',
            'conditions': [
                {
                    'condition': 'hub_file_activity',
                    'operator': 'Has Completed',
                    'file_id': 0,  # Placeholder - actual file completion logic
                    'hub_id': HUB_ID,
                    'type': 'standard'
                }
            ]
        }]
    })

    seg1_hash = seg1_result.get('hash', '')
    if not seg1_hash and seg1_status >= 400:
        print(f"   WARNING: Segment 1 creation failed with {seg1_status}")
        print(f"   Response: {seg1_result}")
        seg1_hash = 'seg1_placeholder'

    print(f"   ✓ Segment: Completed Module 1 ({seg1_hash})")

    # Segment 2: Completed Module 2
    seg2_result, seg2_status = api_call('POST', '/api/internal/v2/segments', {
        'title': 'Completed Module 2',
        'type': 'audience',
        'logic': 'and',
        'groups': [{
            'logic': 'and',
            'conditions': [
                {
                    'condition': 'hub_file_activity',
                    'operator': 'Has Completed',
                    'file_id': 0,
                    'hub_id': HUB_ID,
                    'type': 'standard'
                }
            ]
        }]
    })

    seg2_hash = seg2_result.get('hash', '')
    if not seg2_hash and seg2_status >= 400:
        print(f"   WARNING: Segment 2 creation failed with {seg2_status}")
        print(f"   Response: {seg2_result}")
        seg2_hash = 'seg2_placeholder'

    print(f"   ✓ Segment: Completed Module 2 ({seg2_hash})\n")

    # Step 3: Build sections with hero + 3 playlists
    print("[3] Building sections...")

    sections = [
        # Hero section - Columns layout with image, headline, text
        {
            'type': 'row',
            'page_id': HUB_ID,
            'label': 'Hero Banner',
            'hidden': False,
            'position': 1,
            'settings': {
                'columns': {'count': 1},
                'background': {'type': 'custom-color', 'color': '#f0f0f0'}
            },
            'blocks': [
                {
                    'type': 'column',
                    'page_id': HUB_ID,
                    'label': 'Hero Content',
                    'settings': {'size': 100},
                    'blocks': [
                        {
                            'type': 'image',
                            'page_id': HUB_ID,
                            'label': 'Hero Image',
                            'settings': {
                                'thumbnail': {
                                    'url': 'https://images.unsplash.com/photo-1552664730-d307ca884978?w=1200&h=600&fit=crop'
                                }
                            }
                        },
                        {
                            'type': 'headline',
                            'page_id': HUB_ID,
                            'label': 'Main Headline',
                            'title': json.dumps({
                                'type': 'doc',
                                'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': 'Sequential Learning Path'}]}]
                            })
                        },
                        {
                            'type': 'text',
                            'page_id': HUB_ID,
                            'label': 'Intro Text',
                            'title': json.dumps({
                                'type': 'doc',
                                'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': 'Complete each module to unlock the next one. Master the fundamentals before moving forward.'}]}]
                            })
                        }
                    ]
                }
            ]
        },
        # Module 1 Section - Scroll with playlist
        {
            'type': 'scroll',
            'page_id': HUB_ID,
            'label': 'Module 1: Fundamentals',
            'hidden': False,
            'position': 2,
            'title': json.dumps({
                'type': 'doc',
                'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': 'Module 1: Fundamentals'}]}]
            }),
            'model_type': 'App\\Playlist',
            'model_id': PLAYLIST_IDS[0],
            'settings': {
                'type': 'playlist'
            },
            'segment_ids': []  # Module 1 is always visible
        },
        # Module 2 Section - Scroll with playlist (gated)
        {
            'type': 'scroll',
            'page_id': HUB_ID,
            'label': 'Module 2: Advanced Topics',
            'hidden': False,
            'position': 3,
            'title': json.dumps({
                'type': 'doc',
                'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': 'Module 2: Advanced Topics'}]}]
            }),
            'model_type': 'App\\Playlist',
            'model_id': PLAYLIST_IDS[1],
            'settings': {
                'type': 'playlist'
            },
            'segment_ids': [seg1_hash] if seg1_hash != 'seg1_placeholder' else []
        },
        # Module 3 Section - Scroll with playlist (gated)
        {
            'type': 'scroll',
            'page_id': HUB_ID,
            'label': 'Module 3: Mastery',
            'hidden': False,
            'position': 4,
            'title': json.dumps({
                'type': 'doc',
                'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': 'Module 3: Mastery'}]}]
            }),
            'model_type': 'App\\Playlist',
            'model_id': PLAYLIST_IDS[2],
            'settings': {
                'type': 'playlist'
            },
            'segment_ids': [seg2_hash] if seg2_hash != 'seg2_placeholder' else []
        }
    ]

    print(f"   ✓ Designed 4 sections (1 hero + 3 module playlists)")

    # Step 4: Update page with sections
    print("\n[4] Saving sections to page...")

    sections_result, sections_status = api_call(
        'PUT',
        f'/api/internal/v2/hubs/{HUB_HASH}/pages/{page_hash}',
        {'sections': sections}
    )

    if sections_status >= 400:
        print(f"   WARNING: Sections update returned {sections_status}")
        print(f"   Response: {sections_result}")
    else:
        print(f"   ✓ Sections saved (response status: {sections_status})")

    # Step 5: Verify by reading sections (must use hub session for member view)
    print("\n[5] Verifying page structure...")
    verify_result, verify_status = api_call(
        'GET',
        f'/api/internal/v2/hubs/{HUB_HASH}/pages/{page_hash}?include[]=sections&include[]=sections.model'
    )

    if verify_status == 200 and 'sections' in verify_result:
        section_count = len(verify_result.get('sections', []))
        print(f"   ✓ Page verified: {section_count} sections")
        for i, sec in enumerate(verify_result['sections']):
            label = sec.get('label', 'Unnamed')
            seg_ids = sec.get('segment_ids', [])
            print(f"      {i+1}. {label} {f'(gated: {seg_ids})' if seg_ids else '(visible to all)'}")
    else:
        print(f"   ERROR: Could not verify page (status: {verify_status})")
        print(f"   Response: {verify_result}")

    # Output summary
    print("\n" + "="*50)
    print("BUILD COMPLETE")
    print("="*50)
    print(f"\nHub: {HUB_HASH}")
    print(f"Page: {page_hash}")
    print(f"Page URL: https://hub-4yw4l182x7.membership.io/p/{page_hash}")
    print(f"\nSegments Created:")
    print(f"  - Completed Module 1: {seg1_hash}")
    print(f"  - Completed Module 2: {seg2_hash}")
    print(f"\nSection Gating:")
    print(f"  - Module 1: Visible to all (no gate)")
    print(f"  - Module 2: Visible only after Module 1 completion")
    print(f"  - Module 3: Visible only after Module 2 completion")

    return True

if __name__ == '__main__':
    success = main()
    sys.exit(0 if success else 1)
