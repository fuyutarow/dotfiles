# Gives the package skeleton its UUID and first files; does nothing once the placeholder is gone.
using UUIDs
mark = "<the parent's uuid>"
text = read("Project.toml", String)
if occursin(mark, text)
    name = match(r"^name = \"(\w+)\""m, text)[1]
    id = string(uuid4())
    for file in ("Project.toml", "test/Project.toml")
        write(file, replace(read(file, String), mark => id))
    end
    mkpath("src")
    isfile("src/$name.jl") || write("src/$name.jl", "module $name\nend # module\n")
    isfile("test/runtests.jl") || write(
        "test/runtests.jl",
        "using $name\nusing Test\n\n@testset \"$name\" begin\n    @test $name isa Module\nend\n",
    )
end
