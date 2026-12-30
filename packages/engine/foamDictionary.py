# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0

"""Just enough of OpenFOAM's dictionary format for the node program: read a case's controlDict, its mesh's boundary file and its fields'
boundary conditions, and find the brace block of a function object to change in a run's copy.

A dictionary is entries `key value...;` and `key { ... }`; values are words, numbers, strings and lists `( ... )`, a list may be counted
(`2(a b)`) or typed (`List<word> 2(a b)`); comments are `//` and `/* */`; directives (`#include`, `#sinclude`, `#includeEtc`, ...) and code
blocks `#{ ... #}` are kept as they are and not followed. That covers what the cases' dictionaries hold for what is read here; a value
written with macros (`$internalField`) is read as the word.
"""

import re

_TOKEN = re.compile(r'''
    (?P<space>\s+)
  | (?P<comment>//[^\n]*|/\*.*?\*/)
  | (?P<code>\#\{.*?\#\})
  | (?P<string>"(?:[^"\\]|\\.)*")
  | (?P<punct>[{}();\[\]])
  | (?P<word>[^\s{}();"\[\]]+)
''', re.S | re.X)


class FoamDictionaryProblem(Exception):
    pass


def tokens(text):
    """[(kind, text, start, end)] without spaces and comments."""
    found = []
    position = 0
    while position < len(text):
        match = _TOKEN.match(text, position)
        if not match:
            raise FoamDictionaryProblem(f"cannot read the dictionary at character {position}")
        kind = match.lastgroup
        if kind not in ("space", "comment"):
            found.append((kind, match.group(), match.start(), match.end()))
        position = match.end()
    return found


class _Parser:
    def __init__(self, text, name):
        self.tokens, self.index, self.name = tokens(text), 0, name

    def peek(self, offset=0):
        at = self.index + offset
        return self.tokens[at] if at < len(self.tokens) else None

    def take(self):
        token = self.peek()
        if token is None:
            raise FoamDictionaryProblem(f"{self.name} ends before it should")
        self.index += 1
        return token

    def dictionary(self, closing=None):
        """{key: value} until `}` (or the end); a value is a dict, or a list of items (a word, a string, a list)."""
        entries = {}
        while True:
            token = self.peek()
            if token is None:
                if closing:
                    raise FoamDictionaryProblem(f"{self.name}: a {{ is not closed")
                return entries
            if token[1] == "}":
                if not closing:
                    raise FoamDictionaryProblem(f"{self.name}: a }} closes nothing")
                self.take()
                return entries
            if token[1] == ";":
                self.take()
                continue
            kind, key, _, _ = self.take()
            if key.startswith("#"):
                # A directive and its argument (#include "file"; #inputMode merge) are kept under their own name.
                argument = self.take()[1] if self.peek() and self.peek()[0] in ("string", "word") and not key.startswith("#{") else None
                entries.setdefault(key, []).append(argument)
                continue
            if kind == "string":
                key = key[1:-1]
            if self.peek() and self.peek()[1] == "{":
                self.take()
                entries[key] = self.dictionary(closing="}")
            else:
                entries[key] = self.values()
        return entries

    def values(self):
        """The items of an entry up to its `;`."""
        items = []
        while True:
            token = self.take()
            if token[1] == ";":
                return items
            if token[1] in ("}", ")"):
                raise FoamDictionaryProblem(f"{self.name}: an entry is not ended with ;")
            items.append(self.item(token))

    def item(self, token):
        if token[1] == "(":
            return self.list_()
        if token[1] == "{":
            return self.dictionary(closing="}")
        if token[0] == "string":
            return token[1][1:-1]
        return token[1]

    def list_(self):
        """The items of a list after its `(`; a word followed by `{` is a named dictionary, kept as (name, dict)."""
        items = []
        while True:
            token = self.take()
            if token[1] == ")":
                return items
            if token[0] in ("word", "string") and self.peek() and self.peek()[1] == "{":
                self.take()
                items.append((token[1].strip('"'), self.dictionary(closing="}")))
            else:
                items.append(self.item(token))


def _strip_counts(values):
    """An entry's values without a leading type and count: `List<word> 2 (a b)` and `2(a b)` give [[a, b]]."""
    while values and isinstance(values[0], str) and (values[0].startswith("List<") or re.fullmatch(r"\d+", values[0])) and len(values) > 1:
        values = values[1:]
    return values


def parse(text, name="dictionary"):
    return _Parser(text, name).dictionary()


def word(dictionary, key, default=None):
    """An entry's single word, or default."""
    values = dictionary.get(key)
    if not isinstance(values, list) or not values or not isinstance(values[0], str):
        return default
    return values[0]


def number(dictionary, key, default=None):
    text = word(dictionary, key)
    try:
        return float(text) if text is not None else default
    except ValueError:
        return default


def words(dictionary, key):
    """An entry's list of words: `(a b)`, `2(a b)`, `List<word> 2(a b)` or a single word."""
    values = _strip_counts(dictionary.get(key) or [])
    if len(values) == 1 and isinstance(values[0], list):
        return [item for item in values[0] if isinstance(item, str)]
    return [item for item in values if isinstance(item, str)]


def switch(dictionary, key, default=False):
    value = word(dictionary, key)
    if value is None:
        return default
    return value.lower() in ("yes", "on", "true", "y", "t")


def boundary(text, name="boundary"):
    """A mesh's patches from its constant/polyMesh/boundary: [{name, type, groups, faces}] in the mesh's order."""
    parser = _Parser(text, name)
    patches = []
    while parser.peek() is not None:
        token = parser.take()
        if token[1] == "FoamFile" and parser.peek() and parser.peek()[1] == "{":
            parser.take()
            parser.dictionary(closing="}")
        elif token[1] == "(":
            for item in parser.list_():
                if isinstance(item, tuple):
                    entry = item[1]
                    patches.append({"name": item[0], "type": word(entry, "type", ""), "groups": words(entry, "inGroups"), "faces": int(number(entry, "nFaces", 0))})
            break
    if not patches:
        raise FoamDictionaryProblem(f"{name} lists no patches")
    return patches


def condition_of(boundary_field, patch):
    """The boundary condition a field gives a patch, as OpenFOAM chooses it: the patch's own name, else a group it is in, else a regular
    expression that matches its name (the last written first). None when nothing does."""
    if patch["name"] in boundary_field and isinstance(boundary_field[patch["name"]], dict):
        return boundary_field[patch["name"]]
    for group in patch["groups"]:
        if group in boundary_field and isinstance(boundary_field[group], dict):
            return boundary_field[group]
    for key in reversed(list(boundary_field)):
        value = boundary_field[key]
        if not isinstance(value, dict) or not any(mark in key for mark in "()|.*?[+^$"):
            continue
        pattern, flags = key, 0
        if pattern.startswith("(?i)"):
            pattern, flags = pattern[4:], re.I
        try:
            if re.fullmatch(pattern, patch["name"], flags):
                return value
        except re.error:
            continue
    return None


def patches_in(patches, group):
    """The patches a name selects, as externalCoupled selects them: a patch of that name, or the patches in that group, in mesh order."""
    return [patch for patch in patches if patch["name"] == group or group in patch["groups"]]


def block_of(text, type_name):
    """(start, end) of each brace block whose entries say `type <type_name>;` (end just before its closing brace)."""
    found = []
    for match in re.finditer(r'\btype\s+' + re.escape(type_name) + r'\s*;', _blank_comments(text)):
        depth, start = 0, None
        for index in range(match.start(), -1, -1):
            if text[index] == "}":
                depth += 1
            elif text[index] == "{":
                if depth == 0:
                    start = index
                    break
                depth -= 1
        if start is None:
            continue
        depth = 0
        for index in range(start, len(text)):
            if text[index] == "{":
                depth += 1
            elif text[index] == "}":
                depth -= 1
                if depth == 0:
                    found.append((start, index))
                    break
    return found


def _blank_comments(text):
    """The text with its comments replaced by spaces of the same length, so positions stay where they are."""
    return re.sub(r'//[^\n]*|/\*.*?\*/', lambda match: " " * len(match.group()), text, flags=re.S)


def set_entry(text, key, value):
    """The dictionary text with its top-level `key ...;` set to value (added at the end when absent)."""
    blanked = _blank_comments(text)
    depth = 0
    for match in re.finditer(r'[{}]|^[ \t]*' + re.escape(key) + r'\s+[^;{]*;', blanked, re.M):
        if match.group() == "{":
            depth += 1
        elif match.group() == "}":
            depth -= 1
        elif depth == 0:
            indent = re.match(r'[ \t]*', match.group()).group()
            return text[:match.start()] + f"{indent}{key} {value};" + text[match.end():]
    return text.rstrip() + f"\n\n{key} {value};\n"


def top_block(text, key):
    """(open, close) of the top-level `key { ... }` block's braces, or None."""
    blanked = _blank_comments(text)
    depth = 0
    for match in re.finditer(r'[{}]|^[ \t]*' + re.escape(key) + r'\s*\{', blanked, re.M):
        if match.group() == "{":
            depth += 1
        elif match.group() == "}":
            depth -= 1
        elif depth == 0:
            opening = match.end() - 1
            level = 0
            for index in range(opening, len(blanked)):
                if blanked[index] == "{":
                    level += 1
                elif blanked[index] == "}":
                    level -= 1
                    if level == 0:
                        return opening, index
            raise FoamDictionaryProblem(f"the block {key} is not closed")
    return None


def insert_in_block(text, key, entries):
    """The text with entries added at the end of its top-level `key { }` block, the block added when absent."""
    found = top_block(text, key)
    if found is None:
        return text.rstrip() + f"\n\n{key}\n{{\n{entries}}}\n"
    return text[:found[1]] + entries + text[found[1]:]


def set_in_block(text, key, entry, value):
    """The text with `entry value;` last in its top-level `key { }` block (so it overrides one before it), the block added when absent."""
    return insert_in_block(text, key, f"    {entry} {value};\n")


def boundary_entries(text):
    """[(key, key_start, open_brace, close_brace)] of each dictionary entry in a field's boundaryField, its key without quotes."""
    blanked = _blank_comments(text)
    start = re.search(r"^\s*boundaryField\s*\{", blanked, re.M)
    if not start:
        raise FoamDictionaryProblem("the field has no boundaryField")
    entries, index, depth = [], start.end(), 1
    key_start = None
    while index < len(blanked) and depth:
        character = blanked[index]
        if depth == 1 and key_start is None and not character.isspace() and character not in "{};":
            key_start = index
            if character == '"':
                index = blanked.index('"', index + 1)
        elif character == ";" and depth == 1:
            key_start = None
        elif character == "{":
            depth += 1
            if depth == 2:
                opening = index
        elif character == "}":
            depth -= 1
            if depth == 1 and key_start is not None:
                key = blanked[key_start:opening].strip().strip('"')
                entries.append((key, key_start, opening, index))
                key_start = None
        index += 1
    return entries


def seed_condition(text, patch, settings):
    """The field's text with the patch's boundary condition given these entries ({key: value text}): set in the patch's own entry, or in
    a copy of the group's or pattern's entry it took its condition from, written as the patch's own at the top of boundaryField."""
    boundary_field = parse(text[re.search(r"^\s*boundaryField\s*\{", _blank_comments(text), re.M).start():])["boundaryField"]
    condition = condition_of(boundary_field, patch)
    if condition is None:
        raise FoamDictionaryProblem(f"the field gives patch {patch['name']} no condition")
    key = next(name for name, value in boundary_field.items() if value is condition)
    found = next((entry for entry in boundary_entries(text) if entry[0] == key), None)
    if found is None:
        raise FoamDictionaryProblem(f"the entry {key} could not be found")
    _, key_start, opening, closing = found
    body = text[opening + 1:closing]
    for name, value in settings.items():
        body = set_entry(body, name, value)
    if key == patch["name"]:
        return text[:opening + 1] + body + text[closing:]
    place = re.search(r"^\s*boundaryField\s*\{", _blank_comments(text), re.M).end()
    return text[:place] + f"\n    {patch['name']}\n    {{{body.rstrip()}\n    }}" + text[place:]
