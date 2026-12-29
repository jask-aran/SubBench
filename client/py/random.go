package py

import "math/bits"

// Random is random.Random(seed): the Mersenne Twister, seeded as Python seeds an int.
type Random struct {
	state [624]uint32
	index int
}

func NewRandom(seed uint64) *Random {
	key := []uint32{uint32(seed)}
	if high := uint32(seed >> 32); high != 0 {
		key = append(key, high)
	}
	r := &Random{index: 624}
	mt := &r.state
	mt[0] = 19650218
	for i := 1; i < 624; i++ {
		mt[i] = 1812433253*(mt[i-1]^mt[i-1]>>30) + uint32(i)
	}
	i, j := 1, 0
	for k := max(624, len(key)); k > 0; k-- {
		mt[i] = (mt[i] ^ (mt[i-1]^mt[i-1]>>30)*1664525) + key[j] + uint32(j)
		i++
		j++
		if i >= 624 {
			mt[0], i = mt[623], 1
		}
		if j >= len(key) {
			j = 0
		}
	}
	for k := 623; k > 0; k-- {
		mt[i] = (mt[i] ^ (mt[i-1]^mt[i-1]>>30)*1566083941) - uint32(i)
		i++
		if i >= 624 {
			mt[0], i = mt[623], 1
		}
	}
	mt[0] = 0x80000000
	return r
}

func (r *Random) next() uint32 {
	mt := &r.state
	if r.index >= 624 {
		for k := range 624 {
			y := mt[k]&0x80000000 | mt[(k+1)%624]&0x7fffffff
			v := mt[(k+397)%624] ^ y>>1
			if y&1 != 0 {
				v ^= 0x9908b0df
			}
			mt[k] = v
		}
		r.index = 0
	}
	y := mt[r.index]
	r.index++
	y ^= y >> 11
	y ^= y << 7 & 0x9d2c5680
	y ^= y << 15 & 0xefc60000
	return y ^ y>>18
}

// Below is randrange(n), for n under 2**32.
func (r *Random) Below(n int) int {
	shift := 32 - bits.Len(uint(n))
	for {
		if v := int(r.next() >> shift); v < n {
			return v
		}
	}
}
