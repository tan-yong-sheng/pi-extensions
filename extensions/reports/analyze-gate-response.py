#!/usr/bin/env python3
"""Analyze how agents respond to file-token gate blocks."""
import json, re, os, glob
from collections import defaultdict, Counter

GATE_SESSIONS = [
    "/home/tys203831/.pi/agent/sessions/--tmp-pi-gate-pr--/2026-11-19T10-53-27-745Z_01a1f370-a340-7074-9529-65e19b8b7483.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-Documents-Coding-nextflux--/2026-11-23T13-48-56-743Z_01a208aa-bc26-7692-beb7-a8606277a2b5.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-tan-yong-sheng-skills--/2026-11-23T20-24-26-493Z_01a20a14-d27b-7190-b4af-2af5dded3f43.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-tan-yong-sheng-skills--/2026-11-23T19-13-43-040Z_01a209d4-127e-743d-89dd-d18ce9d0bd9d.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-24T20-43-02-766Z_01a20f4c-36ed-71ac-a227-8e94eeb404e6.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-22T11-48-16-849Z_01a20315-e74e-7595-b6e8-696041d92dee.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-16T09-29-08-489Z_01a1e3b0-5c88-77d2-8240-4ac1f0e72693.jsonl",
    "/home/tys203831/.pi/agent/sessions/--tmp-opencode-lg-test--/2026-11-19T07-02-39-306Z_01a1f29d-53c9-72c8-a39f-222ef5d9b954.jsonl",
    "/home/tys203831/.pi/agent/sessions/--tmp-opencode-lg-test--/2026-11-19T08-03-31-560Z_01a1f2d5-0e67-77c4-81f9-e8ef56dacabd.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent-extensions--/2026-11-21T05-57-50-909Z_01a1fcae-b6bc-767b-899d-7f8849bddcb9.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-23T12-21-23-572Z_01a2085a-93f2-769d-922c-e73bcebe3b6a.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-19T05-34-45-799Z_01a1f24c-dc27-73dd-a811-f78915cfe75d.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-21T05-19-45-724Z_01a1fc8b-d83a-7185-a2ca-534fdd4ee6f7.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-24T19-40-05-480Z_01a20f12-93e7-73a4-974b-8f2420dc1506.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-25T08-50-04-625Z_01a211e5-d4d0-7049-97ee-124212af5889.jsonl",
    "/home/tys203831/.pi/agent/sessions/--home-tys203831-.pi-agent--/2026-11-20T09-12-22-527Z_01a1f83a-72fe-705a-a137-5951f5670c84.jsonl",
]

responses = Counter()
details = []

for path in GATE_SESSIONS:
    if not os.path.exists(path):
        continue
    
    with open(path) as f:
        lines = f.readlines()
    
    # Find gate block events
    for i, line in enumerate(lines):
        if 'file-token gate:' not in line:
            continue
        
        # Parse the line
        try:
            obj = json.loads(line)
        except:
            continue
        
        # Look for the block reason in tool result
        content = ''
        if isinstance(obj.get('message'), dict):
            msg = obj['message']
            if msg.get('role') == 'toolResult':
                content = json.dumps(msg.get('content', []))
        
        if 'file-token gate:' not in content:
            continue
        
        # Find what happened next - look at next few assistant messages
        next_actions = []
        for j in range(i+1, min(i+10, len(lines))):
            try:
                next_obj = json.loads(lines[j])
            except:
                continue
            
            msg = next_obj.get('message', {})
            if msg.get('role') == 'assistant':
                # Check for tool calls
                for c in msg.get('content', []):
                    if c.get('type') == 'toolCall':
                        tool_name = c.get('name', '')
                        args = c.get('arguments', {})
                        # Summarize the action
                        if tool_name == 'bash':
                            cmd = args.get('command', '')[:100]
                            next_actions.append(f"bash: {cmd}")
                        elif tool_name == 'edit':
                            path = args.get('path', '')
                            next_actions.append(f"edit: {path}")
                        elif tool_name == 'write':
                            path = args.get('path', '')
                            next_actions.append(f"write: {path}")
                        elif tool_name == 'read':
                            path = args.get('path', '')
                            next_actions.append(f"read: {path}")
                        else:
                            next_actions.append(f"{tool_name}")
                
                # Check for text response
                for c in msg.get('content', []):
                    if c.get('type') == 'text':
                        text = c.get('text', '')[:200]
                        if text.strip():
                            next_actions.append(f"text: {text[:100]}")
                
                if next_actions:
                    break
        
        # Categorize response
        response_type = 'unknown'
        action_str = ' | '.join(next_actions[:3])
        
        if any('bash' in a and ('git add' in a or 'git commit' in a or 'git push' in a) for a in next_actions):
            response_type = 'retry_git'
        elif any('edit' in a or 'write' in a for a in next_actions):
            response_type = 'edit_files'
        elif any('read' in a for a in next_actions):
            response_type = 'read_files'
        elif any('text' in a for a in next_actions):
            # Check if text mentions splitting, reducing, or working around
            text_content = ' '.join(next_actions).lower()
            if 'split' in text_content or 'reduce' in text_content or 'smaller' in text_content or 'break' in text_content:
                response_type = 'acknowledge_and_adjust'
            elif '5000' in text_content or 'token' in text_content or 'limit' in text_content:
                response_type = 'discuss_limit'
            else:
                response_type = 'text_response'
        
        responses[response_type] += 1
        details.append({
            'session': os.path.basename(path)[:20],
            'line': i,
            'response_type': response_type,
            'next_actions': next_actions[:5],
        })

print("=== FILE-TOKEN GATE RESPONSE ANALYSIS ===")
print(f"Total gate blocks analyzed: {len(details)}")
print(f"\nResponse types:")
for rtype, count in responses.most_common():
    print(f"  {rtype}: {count}")

print(f"\n=== DETAILED BREAKDOWN ===")
for d in details:
    print(f"\nSession {d['session']}... line {d['line']}")
    print(f"  Response: {d['response_type']}")
    for a in d['next_actions']:
        print(f"    -> {a}")
