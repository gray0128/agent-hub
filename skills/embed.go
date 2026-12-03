package skills

import (
	"embed"
	"io/fs"
	"path"
	"sort"
)

//go:embed ahub/SKILL.md
var AhubSkillMD string

//go:embed ahub/references/*.md
var AhubSkillReferences embed.FS

// SkillReference represents a progressive-disclosure reference markdown file embedded under ahub/references/.
type SkillReference struct {
	Name    string
	Content string
}

// ReferenceFiles returns all embedded ahub skill reference documents sorted by filename.
func ReferenceFiles() ([]SkillReference, error) {
	entries, err := fs.ReadDir(AhubSkillReferences, "ahub/references")
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	refs := make([]SkillReference, 0, len(names))
	for _, name := range names {
		data, err := AhubSkillReferences.ReadFile(path.Join("ahub/references", name))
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
