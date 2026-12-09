//go:build windows

package agydesktop

import (
	"context"
	"net"
	"net/http"
	"time"
)

func ListenUDS(_ string) (net.Listener, func(), error) {
	return nil, nil, ErrUnsupportedPlatform
}

func NewUDSHTTPClient(_ string, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
				return nil, ErrUnsupportedPlatform
			},
		},
	}
}
