# Sets SWIFT_SOURCES to the app's Swift files in the given folder, except main.swift, one array element per file.
# The repo may sit under a path with spaces; a word-split `$(ls ...)` list breaks there.
# macOS ships bash 3.2, so this is a plain loop, not mapfile.
swift_sources() {
  SWIFT_SOURCES=()
  local file
  for file in "$1"/*.swift; do [[ "${file##*/}" == main.swift ]] || SWIFT_SOURCES+=("$file"); done
}
