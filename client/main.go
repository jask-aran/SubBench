package main

import (
	"fmt"
	"os"
	"runtime/debug"
	"time"

	_ "modernc.org/sqlite"

	"github.com/jask-aran/SubBench/client/estimate"
	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

func main() {
	debug.SetGCPercent(50)
	if len(os.Args) > 3 && os.Args[1] == "_reports" {
		at, _, _ := py.FromISO(os.Args[3])
		store.Now = func() time.Time { return at }
		db, err := store.Open(os.Args[2])
		if err != nil {
			panic(err)
		}
		reports, err := estimate.Reports(db)
		if err != nil {
			panic(err)
		}
		for i, name := range reports.Keys {
			fmt.Printf("%s %s\n", name, py.Dumps(reports.Vals[i], py.Style{}))
		}
	}
	if len(os.Args) > 2 && os.Args[1] == "_usage" {
		r := usage.NewReader(os.Args[2], usage.BundledPrices())
		result := r.Read()
		hours := []any{}
		for _, h := range result.Hours {
			hours = append(hours, []any{h.Hour, h.Model, h.Input, h.Write, h.Read, h.Output, h.Reasoning, h.Requests, h.Cost})
		}
		fmt.Printf("%s\n%s\n", py.Dumps(result.Report, py.Style{Compact: true, SortKeys: true}), py.Dumps(hours, py.Style{}))
	}
}
