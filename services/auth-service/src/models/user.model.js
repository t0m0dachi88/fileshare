import mongoose from "mongoose";


const userSchema = new mongoose.Schema({
    username: {
        type: String,
        required: [ true, "Username is required" ],
        unique: [ true, "Username must be unique" ]
    },
    email: {
        type: String,
        required: [ true, "Email is required" ],
        unique: [ true, "Email must be unique" ],
        match: [
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "Please provide a valid email address"
],
         trim: true,
         lowercase: true
    },
    password: {
        type: String,
        required: [ true, "Password is required" ]
    },
        role:{ 
            type: String,
            enum: ['user', 'admin'],
            default: 'user'
        },
    
}, { timestamps: true })

const userModel = mongoose.model("users", userSchema)

export default userModel;