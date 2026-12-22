package main

import "encoding/binary"

// mixChunk adds one S16_LE interleaved source into dst, saturating instead of wrapping. dst is
// zeroed by the caller before the first source is added.
func mixChunk(dst, src []byte) {
	n := len(dst)
	if len(src) < n {
		n = len(src)
	}
	n &^= 1
	for i := 0; i+1 < n; i += 2 {
		a := int16(binary.LittleEndian.Uint16(dst[i : i+2]))
		b := int16(binary.LittleEndian.Uint16(src[i : i+2]))
		sum := int32(a) + int32(b)
		if sum > 32767 {
			sum = 32767
		} else if sum < -32768 {
			sum = -32768
		}
		binary.LittleEndian.PutUint16(dst[i:i+2], uint16(int16(sum)))
	}
}
