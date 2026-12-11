// Static routes are served from the embedded prerendered HTML (one request

// brotli bytes `rosetack build` precompressed (dist/<file>.br) - zero
// per-request compression CPU - with weak ETags so repeat visits cost a

// detects the route mismatch and client-renders the requested route, so

// /metrics answers the Prometheus text format, and UPSTREAM=<url> turns the

// and unbaked /api routes are reverse-proxied to the Node/edge backend.
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// all: carries dotfiles a project puts in public/ (.well-known, .nojekyll) -
// plain dist would silently drop them from the shipped binary.
//
//go:embed all:dist
var dist embed.FS

// CPU burn and allocation churn for output that can never change.
// Brotli needs no cache at all: `rosetack build` writes dist/<file>.br next

// zero per-request compression CPU, and the same wire size the Node server
// produces by compressing the file in memory.
var (
	fileCache sync.Map // name -> []byte (nil when missing)
	gzipCache sync.Map // name -> []byte
	etagCache sync.Map
)

func readDist(name string) ([]byte, bool) {
	if v, ok := fileCache.Load(name); ok {
		b, ok := v.([]byte)
		return b, ok && b != nil
	}
	b, err := dist.ReadFile(name)
	if err != nil {
		fileCache.Store(name, nil)
		return nil, false
	}
	fileCache.Store(name, b)
	return b, true
}

// gzipBytes compresses at level 9, not the default 6: the result is cached
// forever (see gzipCache), so the extra CPU is paid once per file while every
// gzip client - the ones that do not send Accept-Encoding: br - gets ~200

func gzipBytes(body []byte) []byte {
	var buf bytes.Buffer
	gz, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = gz.Write(body)
	_ = gz.Close()
	return buf.Bytes()
}

func etagOf(body []byte) string {
	h := fnv.New32a()
	_, _ = h.Write(body)
	return fmt.Sprintf(`W/"%d-%x"`, len(body), h.Sum32())
}

func writeBody(w http.ResponseWriter, r *http.Request, name string, body []byte, encoding string, etag string) {
	h := w.Header()
	h.Set("Content-Type", mimeOf(name))
	// A content-hashed asset can never change under its own URL - the bundler
	// writes a new name when the bytes move. An hour would send every repeat
	// visitor back to revalidate a file that is already immutable.
	if hashedAsset.MatchString(path.Base(name)) {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "public, max-age=3600")
	}
	h.Set("ETag", etag)

	if strings.HasPrefix(mimeOf(name), "text/html") {
		for k, v := range headersFor(r.URL.Path) {
			h.Set(k, v)
		}
	}

	// The bytes below are content-negotiated on Accept-Encoding, and a route
	// may declare its own Vary dimensions (an i18n redirect varies on
	// Accept-Language). Header.Set replaces by name, so merge - a cache must
	// see both dimensions, never just the last writer's.
	if vary := h.Get("Vary"); vary == "" {
		h.Set("Vary", "Accept-Encoding")
	} else if !strings.Contains(strings.ToLower(vary), "accept-encoding") {
		h.Set("Vary", vary+", Accept-Encoding")
	}

	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	// A media element seeks by asking for bytes; without 206 a <video> cannot
	// scrub (and Safari may not play at all). The identity representation is
	// the one that can be sliced - a compressed body has its own offsets.
	if encoding == "" {
		h.Set("Accept-Ranges", "bytes")
		if rng := r.Header.Get("Range"); rng != "" {
			start, end, ok, invalid := parseByteRange(rng, len(body))
			if invalid {
				h.Set("Content-Range", fmt.Sprintf("bytes */%d", len(body)))
				h.Set("Content-Length", "0")
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			if ok {
				h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(body)))
				h.Set("Content-Length", strconv.Itoa(end-start+1))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(body[start : end+1])
				return
			}
		}
	}
	if encoding != "" {
		h.Set("Content-Encoding", encoding)
	}
	_, _ = w.Write(body)
}

// parseByteRange reads ONE range in the inclusive form HTTP states it.
// ok=false / invalid=false is a request to answer with the whole file (a
// multi-range, or a unit we do not slice); invalid=true is a well-formed
// range outside the body, which RFC 9110 answers 416 with the real size.
func parseByteRange(header string, size int) (int, int, bool, bool) {
	if !strings.HasPrefix(header, "bytes=") {
		return 0, 0, false, false
	}
	if size == 0 {
		return 0, 0, false, true
	}
	spec := strings.TrimSpace(strings.TrimPrefix(header, "bytes="))
	if strings.Contains(spec, ",") {
		return 0, 0, false, false
	}
	parts := strings.SplitN(spec, "-", 2)
	if len(parts) != 2 {
		return 0, 0, false, false
	}
	from, to := strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
	if from == "" {
		n, err := strconv.Atoi(to)
		if err != nil || n <= 0 {
			return 0, 0, false, true
		}
		start := size - n
		if start < 0 {
			start = 0
		}
		return start, size - 1, true, false
	}
	start, err := strconv.Atoi(from)
	if err != nil || start < 0 {
		return 0, 0, false, false
	}
	end := size - 1
	if to != "" {
		end, err = strconv.Atoi(to)
		if err != nil {
			return 0, 0, false, false
		}
		if end < start {
			return 0, 0, false, true
		}
		if end >= size {
			end = size - 1
		}
	}
	if start >= size {
		return 0, 0, false, true
	}
	return start, end, true, false
}

// serveFile writes the embedded file to w - build-precompressed brotli when

func serveFile(w http.ResponseWriter, r *http.Request, name string) bool {
	// Precompression siblings are internal build artifacts (innovation #28):
	// a direct request for dist/<file>.br must not answer raw brotli bytes

	if base, ok := strings.CutSuffix(name, ".br"); ok {
		if _, ok := readDist(base); ok {
			return false
		}
	} else if base, ok := strings.CutSuffix(name, ".gz"); ok {
		if _, ok := readDist(base); ok {
			return false
		}
	}
	body, ok := readDist(name)
	if !ok {
		return false
	}
	etag, _ := etagCache.LoadOrStore(name, etagOf(body))
	tag := etag.(string)
	// A Range request is answered from the identity bytes: a compressed
	// variant has its own offsets, so slicing it would lie about the size.
	// The Node servers resolve the same race the same way.
	if r.Header.Get("Range") != "" {
		writeBody(w, r, name, body, "", tag)
		return true
	}
	ae := r.Header.Get("Accept-Encoding")
	if strings.Contains(ae, "br") {
		if br, ok := readDist(name + ".br"); ok {
			writeBody(w, r, name, br, "br", tag)
			return true
		}
	}
	if strings.Contains(ae, "gzip") {
		gz, _ := gzipCache.LoadOrStore(name, gzipBytes(body))
		writeBody(w, r, name, gz.([]byte), "gzip", tag)
		return true
	}
	writeBody(w, r, name, body, "", tag)
	return true
}

var mimeTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".mjs":         "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".jpg":         "image/jpeg",
	".jpeg":        "image/jpeg",
	".gif":         "image/gif",
	".webp":        "image/webp",
	".ico":         "image/x-icon",
	".woff":        "font/woff",
	".woff2":       "font/woff2",
	".txt":         "text/plain; charset=utf-8",
	".map":         "application/json; charset=utf-8",
}

func mimeOf(name string) string {
	if m, ok := mimeTypes[strings.ToLower(path.Ext(name))]; ok {
		return m
	}
	return "application/octet-stream"
}

// hashedAsset matches the bundler's content-hash suffix (client-9f3a1c2d.js).
// Only the hash shape earns `immutable`; a hand-named logo.png keeps an hour.
var hashedAsset = regexp.MustCompile(`-[0-9a-f]{8,}\.`)

type headerRule struct {
	Pattern string            `json:"pattern"`
	Headers map[string]string `json:"headers"`
}

type headerConfig struct {
	Default map[string]string `json:"default"`
	Routes  []headerRule      `json:"routes"`
}

var routeHeaders headerConfig

func loadRouteHeaders() {
	b, err := dist.ReadFile("dist/headers.json")
	if err != nil {
		return
	}
	_ = json.Unmarshal(b, &routeHeaders)
}

// matchPattern mirrors the compiler's matchRoute: equal segment counts, a

func matchPattern(pattern, pathname string) bool {
	pp := strings.Split(pattern, "/")
	xp := strings.Split(pathname, "/")
	if len(pp) != len(xp) {
		return false
	}
	for i := range pp {
		if strings.HasPrefix(pp[i], ":") {
			continue
		}
		if pp[i] != xp[i] {
			return false
		}
	}
	return true
}

// headers, in file order: a later route wins on conflict, so a route

// HTTP header names are case-insensitive, and map iteration order is
// random - an overridden header must not survive under a second spelling.
// The merged map is cached per pathname: routeHeaders is immutable after

// never change - this is one map lookup per request instead of a merge.
var headerCache sync.Map

func headersFor(pathname string) map[string]string {
	if v, ok := headerCache.Load(pathname); ok {
		m, _ := v.(map[string]string)
		return m
	}
	if len(routeHeaders.Default) == 0 && len(routeHeaders.Routes) == 0 {
		return nil
	}
	out := make(map[string]string, len(routeHeaders.Default)+4)
	for k, v := range routeHeaders.Default {
		out[strings.ToLower(k)] = v
	}
	for _, r := range routeHeaders.Routes {
		if matchPattern(r.Pattern, pathname) {
			for k, v := range r.Headers {
				out[strings.ToLower(k)] = v
			}
		}
	}
	headerCache.Store(pathname, out)
	return out
}

// Everything below is stdlib: one ResponseWriter wrapper, atomic counters,

// neither the status code nor the byte count, and the access log needs both.
type statusWriter struct {
	http.ResponseWriter
	status  int
	bytes   int
	proxied bool
}

func (s *statusWriter) WriteHeader(code int) { s.status = code; s.ResponseWriter.WriteHeader(code) }

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	n, err := s.ResponseWriter.Write(b)
	s.bytes += n
	return n, err
}

// Unwrap keeps the optional ResponseWriter interfaces (Flusher, Hijacker,
// Pusher) visible to the reverse proxy. Without it a proxied SSE stream was
// buffered and a WebSocket upgrade could not hijack the connection.
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

var (
	reqTotal  sync.Map // status code -> *atomic.Uint64
	durSumNS  atomic.Int64
	reqCount  atomic.Int64
	inFlight  atomic.Int64
	bootTime  = time.Now()
	accessLog = log.New(os.Stdout, "", 0)
)

func countStatus(code int) {
	v, _ := reqTotal.LoadOrStore(code, &atomic.Uint64{})
	v.(*atomic.Uint64).Add(1)
}

func observe(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w}
		inFlight.Add(1)
		defer inFlight.Add(-1)
		start := time.Now()
		next(sw, r)
		code := sw.status
		if code == 0 {
			code = http.StatusOK
		}
		countStatus(code)
		reqCount.Add(1)
		durSumNS.Add(time.Since(start).Nanoseconds())
		via := ""
		if sw.proxied {
			via = " via=upstream"
		}
		accessLog.Printf("%s %s %s %d %dB %s%s",
			start.UTC().Format(time.RFC3339), r.Method, r.URL.Path, code, sw.bytes,
			time.Since(start).Round(time.Microsecond), via)
	}
}

// metricsHandler answers the Prometheus text exposition format (v0.0.4):

func metricsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	var b strings.Builder
	b.WriteString("# HELP rosetack_http_requests_total Total HTTP requests by status code.\n")
	b.WriteString("# TYPE rosetack_http_requests_total counter\n")
	codes := make([]int, 0, 8)
	reqTotal.Range(func(k, _ any) bool { codes = append(codes, k.(int)); return true })
	sort.Ints(codes) // sync.Map iterates in random order; a scrape must be stable
	for _, c := range codes {
		v, _ := reqTotal.Load(c)
		fmt.Fprintf(&b, "rosetack_http_requests_total{code=\"%d\"} %d\n", c, v.(*atomic.Uint64).Load())
	}
	b.WriteString("# HELP rosetack_http_request_duration_seconds Request duration sum and count.\n")
	b.WriteString("# TYPE rosetack_http_request_duration_seconds summary\n")
	fmt.Fprintf(&b, "rosetack_http_request_duration_seconds_sum %.6f\n", float64(durSumNS.Load())/1e9)
	fmt.Fprintf(&b, "rosetack_http_request_duration_seconds_count %d\n", reqCount.Load())
	b.WriteString("# HELP rosetack_http_requests_in_flight Requests currently being served.\n")
	b.WriteString("# TYPE rosetack_http_requests_in_flight gauge\n")
	fmt.Fprintf(&b, "rosetack_http_requests_in_flight %d\n", inFlight.Load())
	b.WriteString("# HELP rosetack_uptime_seconds Process uptime.\n")
	b.WriteString("# TYPE rosetack_uptime_seconds gauge\n")
	fmt.Fprintf(&b, "rosetack_uptime_seconds %.3f\n", time.Since(bootTime).Seconds())
	_, _ = w.Write([]byte(b.String()))
}

//	UPSTREAM=http://dynamic:3000 ./rosetack-server

// unbaked APIs - so the pure-static deploy keeps its contract byte for byte.

var upstreamProxy *httputil.ReverseProxy

// upstreamBase is the configured UPSTREAM URL, kept for /readyz: a hybrid
// deployment is only ready when the half that renders can be reached.
var upstreamBase string

func setupUpstream() {
	u := os.Getenv("UPSTREAM")
	if u == "" {
		return
	}
	target, err := url.Parse(u)
	if err != nil {
		log.Fatalf("rosetack: UPSTREAM %q is not a URL: %v", u, err)
	}
	upstreamBase = target.String()
	upstreamProxy = httputil.NewSingleHostReverseProxy(target)
	upstreamProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		// The error trail: a dead backend must be visible in the logs, not

		log.Printf("rosetack error: upstream %s failed for %s %s: %v", u, r.Method, r.URL.Path, err)
		http.Error(w, "upstream unavailable", http.StatusBadGateway)
	}
	log.Printf("rosetack: hybrid mode - non-GET requests and unbaked /api routes proxy to %s", u)
}

func proxyUpstream(w http.ResponseWriter, r *http.Request) {
	if sw, ok := w.(*statusWriter); ok {
		sw.proxied = true
	}
	upstreamProxy.ServeHTTP(w, r)
}

func handler(w http.ResponseWriter, r *http.Request) {
	// /metrics is this binary's own endpoint (innovation #34): it must be
	// answered before the file candidates, or the SPA fallback would hand

	if r.URL.Path == "/metrics" {
		metricsHandler(w, r)
		return
	}

	// server action or a form submit goes to the Node/edge backend.
	if upstreamProxy != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		proxyUpstream(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	p := path.Clean(r.URL.Path)
	if p == "." || p == "/" {
		p = "/index.html"
	}
	// Build-owned cache state (the tag index under dist/.rosetack) is never a
	// public asset, even though the embedded tree carries it.
	if p == "/.rosetack" || strings.HasPrefix(p, "/.rosetack/") {
		http.NotFound(w, r)
		return
	}

	// (dist/api/<route>.json, written at build time by `prerender = true`)
	candidates := []string{"dist" + p, "dist" + p + "/index.html", "dist" + p + ".html", "dist" + p + ".json"}
	// A file in public/ answers at the root as well (see the Node servers).
	if strings.HasSuffix(p, ".png") || strings.HasSuffix(p, ".svg") || strings.HasSuffix(p, ".ico") || strings.HasSuffix(p, ".webp") || strings.HasSuffix(p, ".jpg") || strings.HasSuffix(p, ".jpeg") || strings.HasSuffix(p, ".avif") || strings.HasSuffix(p, ".gif") {
		candidates = append(candidates, "dist/public"+p)
	}
	for _, c := range candidates {
		if serveFile(w, r, c) {
			return
		}
	}

	// hits an unbaked route must not receive HTML. Live handlers run on the
	// Node/edge server; this binary only carries GET bodies baked at build -

	if p == "/api" || strings.HasPrefix(p, "/api/") {
		if upstreamProxy != nil {
			proxyUpstream(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"api route is not baked into this binary; run it on the Node or edge server"}`))
		return
	}
	// SPA fallback: serve the shell; the boot script client-renders the route.
	if serveFile(w, r, "dist/index.html") {
		return
	}
	http.NotFound(w, r)
}

func main() {
	loadRouteHeaders()
	setupUpstream()
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	mux := http.NewServeMux()
	// Probes answer from memory, before the SPA fallback can render a document:
	// a k8s readiness gate should not pay for a page, and a dead upstream should
	// surface as 503 rather than a slow 200 that hides the failure.
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if upstreamProxy != nil {
			client := &http.Client{Timeout: 1500 * time.Millisecond}
			resp, err := client.Get(strings.TrimSuffix(upstreamBase, "/") + "/")
			if err != nil {
				http.Error(w, "upstream unavailable: "+err.Error(), http.StatusServiceUnavailable)
				return
			}
			_ = resp.Body.Close()
			if resp.StatusCode >= http.StatusInternalServerError {
				http.Error(w, fmt.Sprintf("upstream answered %d", resp.StatusCode), http.StatusServiceUnavailable)
				return
			}
		}
		_, _ = w.Write([]byte("ready"))
	})
	mux.HandleFunc("/", observe(handler))

	srv := &http.Server{
		Addr:    ":" + port,
		Handler: mux,
		// A stalled header read holds a connection (and a goroutine) forever;
		// the Node server bounds the same thing in `serve`, so the binary does too.
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       75 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		log.Printf("rosetack single-binary server listening on :%s", port)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("rosetack: listen on :%s failed: %v", port, err)
		}
	}()
	select {
	case <-ctx.Done():
		// SIGINT/SIGTERM: stop accepting, let in-flight requests finish, then
		// leave. The Node serve path drains the same way (src/cli/shutdown.ts).
		log.Printf("rosetack: draining in-flight requests")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			log.Printf("rosetack: shutdown did not drain cleanly: %v", err)
		}
		<-done
	case <-done:
		// The listener failed on its own (port in use): log.Fatalf already fired.
	}
}
