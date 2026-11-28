// Go fixture: a definition, a use, and one type error.
package main

import "fmt"

// Add returns the sum of two integers.
func Add(a int, b int) int {
	return a + b
}

func main() {
	// Deliberate: Add expects two ints. gopls must complain here.
	fmt.Println(Add("one", 2))
}
