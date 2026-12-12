package skills

import (
	"embed"
	"errors"
	"io/fs"
	"path"
	"sort"
	"strings"
)

//go:embed ahub/SKILL.md
var AhubSkillMD string

//go:embed ahub
var ahubSkillFS embed.FS

// SkillReference represents an optional reference markdown file embedded under ahub/references/.
type SkillReference struct {
	Name    string
	Content string
}

// ReferenceFiles returns all embedded ahub skill reference documents sorted by filename.
func ReferenceFiles() ([]SkillReference, error) {
	entries, err := fs.ReadDir(ahubSkillFS, "ahub/references")
	if errors.Is(err, fs.ErrNotExist) {
		return []SkillReference{}, nil
	}
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".md") {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	refs := make([]SkillReference, 0, len(names))
	for _, name := range names {
		data, err := ahubSkillFS.ReadFile(path.Join("ahub/references", name))
		if err != nil {
			return nil, err
		}
		refs = append(refs, SkillReference{
			Name:    name,
			Content: string(data),
		})
	}
	return refs, nil
}
