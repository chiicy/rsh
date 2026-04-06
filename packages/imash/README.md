# @rsh/imash

`@rsh/imash` is the placeholder workspace for future IMA integration.

At this stage the package only defines a tiny typed surface so the monorepo layout is ready for follow-up implementation.

Its postinstall step still participates in shared config bootstrapping:

- local install writes or updates `.rsh/config.json` in the current project root
- global install writes or updates `~/.rsh/config.json`
- if the config already exists, imash only adds the missing `ima` section template and preserves existing entries

The install-time shape is:

```json
{
	"baseMountPath": "remote",
	"ssh": {
		"static": "xxxx"
	},
	"ima": {
		"路径名": {}
	}
}
```